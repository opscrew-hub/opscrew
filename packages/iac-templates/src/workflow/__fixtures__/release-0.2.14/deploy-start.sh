# opscrew: generator=0.2.14 template=deploy-steps@2 digest=sha256:163a3e86950f33fb0864a9bb67738c4c46b71c4eea13db3be12ff428dc6f43b7
set -euo pipefail
if [[ ! "$IMAGE" =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::The build job did not report the image digest; re-run the workflow."
  exit 1
fi
echo "Deploying ${TAG:-the new image} as $IMAGE"
ssh_opts=(-i ~/.ssh/opscrew -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20)
previous="$(ssh "${ssh_opts[@]}" "deploy@${HOST}" 'cd /srv/apps/shop && rm -f .env.previous .database.changed && if [ -f .env ]; then cp .env .env.previous && sed -n "s/^APP_IMAGE=//p" .env; fi')"
if [[ "$previous" == opscrew-local/* ]]; then previous=; fi
if [[ -n "$previous" && ! "$previous" =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]]; then previous=unknown; fi
echo "previous=$previous" >> "$GITHUB_OUTPUT"
printf '%s\n' "$REGISTRY_TOKEN" | ssh "${ssh_opts[@]}" "deploy@${HOST}" "DOCKER_CONFIG=/srv/apps/shop/.docker docker login ghcr.io -u '${GITHUB_ACTOR}' --password-stdin"
cat > "$RUNNER_TEMP/opscrew-start.sh" <<'REMOTE'
#!/bin/sh
APPS_DIR="${OPSCREW_APPS_DIR:-/srv/apps}"
EDGE_DIR="${OPSCREW_EDGE_DIR:-/srv/edge}"
set -eu
export DOCKER_CONFIG="$APPS_DIR"/shop/.docker
trap 'docker logout ghcr.io > /dev/null 2>&1' EXIT
cd "$APPS_DIR"/shop
if [ "${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] || [ "${2:-deploy}" != rollback ]; then
  exec 7> .start.lock
  flock 7
fi
if [ -f .snapshots/.held ]; then held="held $(cat .snapshots/.held)"; case "$held" in "held rotation "*) printf '::error::OpsCrew changed nothing on the server: a credential rotation holds the app (the rotation of the plan %s), so its services may have new values the app does not use yet: finish the rotation with opscrew rotate, or put the old values back with opscrew rotate --undo, then try again.\n' "${held#held rotation }" ;; *) printf '::error::OpsCrew changed nothing on the server: a restore holds the app (.snapshots/.held in its folder), so its data may be partly restored: finish the restore with opscrew restore <copy>, or run sh snapshot.sh resume in the app'\''s folder as the deploy user, then try again.\n' ;; esac >&2; exit 1; fi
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
  printf '::error::Deploys of shop are paused after an automatic rollback%s, so OpsCrew refused this deploy and changed nothing. Inspect the crashing release, then run `npx opscrew rollback --env prod --resume` to resume deploys.\n' "$_pause_detail"
  exit 1
fi
echo started > .start.outcome
export APP_IMAGE="$1"
RUN_IMAGE="$1"
MODE="${2:-deploy}"
_release_ran=false
rm -f .database.changed
database=keep
target="${1##*@sha256:}"
snapshot_running() {
  if [ -f .env ]; then
    sed -n 's/^APP_IMAGE=.*@sha256:\([0-9a-f]\{64\}\)$/\1/p' .env
  elif [ -f .running ]; then
    sed -n 's/^[^=]*@sha256:\([0-9a-f]\{64\}\)$/\1/p' .running
  fi
}
running="$(snapshot_running)"
if [ "$MODE" = rollback ] && [ "${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] && [ -f .rollback-database ]; then
  approved=""; choice=""; expiry=""; kept=""
  read -r approved choice expiry kept < .rollback-database || true
  rm -f .rollback-database
  if [ "$approved" != "$target" ]; then
    echo '::warning::The approval to change the database on a rollback (.rollback-database on the server) is for another version, so OpsCrew removed it: this rollback keeps the database as it is.'
  else
    case "$choice" in snapshot) ;; *)
      echo '::error::The one-time approval to change the database on this rollback (.rollback-database on the server) names a choice this server can'\''t carry out, so nothing was changed. Run opscrew rollback again.'
      exit 1 ;;
    esac
    case "$expiry" in "" | *[!0-9]* | ???????????*) expiry=0 ;; esac
    if [ "$expiry" -le "$(date +%s)" ]; then
      echo '::error::The one-time approval to restore or migrate the database on this rollback expired before the run started, so nothing was changed. Run opscrew rollback again.'
      exit 1
    fi
    database="$choice"
  fi
fi
keep_failed() {
  (
    umask 077
    grep -qxF kept .start.outcome 2> /dev/null || rm -rf "$APPS_DIR"/shop/.failed-deploy
    mkdir -p "$APPS_DIR"/shop/.failed-deploy
    docker logs --timestamps --tail 500 "$2" > "$APPS_DIR"/shop/.failed-deploy/"$1".log 2>&1
    if grep -qi 'exec.*operation not permitted' "$APPS_DIR"/shop/.failed-deploy/"$1".log; then printf '::error::The %s container could not start its program ("operation not permitted" in its log). Its image'\''s binary most likely carries a file capability, as FrankenPHP'\''s and Caddy'\''s do (cap_net_bind_service), and OpsCrew runs the app'\''s containers with every capability dropped (cap_drop: ALL) and no-new-privileges, under which the kernel refuses to start such a binary. Drop the capability in your Dockerfile after the FROM line, with setcap -r <binary> where the image has setcap, or by copying the binary over itself (cp <binary> /tmp/copy && mv /tmp/copy <binary>); have the app listen on a port above 1024, and push again.\n' "$1"; fi
    printf 'image=%s\ntime=%s\nfailed=%s\n' "$RUN_IMAGE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$3" > "$APPS_DIR"/shop/.failed-deploy/about
    echo kept > .start.outcome
  ) || true
}
edge() { docker compose -p opscrew-edge -f "$EDGE_DIR"/compose.yaml "$@"; }
if [ "$MODE" != rollback ] || ! docker image inspect "$APP_IMAGE" > /dev/null 2>&1; then
  docker compose pull
fi
docker compose up -d --no-deps --wait db
install_edge() {
mkdir -p "$EDGE_DIR"/sites "$EDGE_DIR"/tls
(
  flock 9
  docker network inspect opscrew-edge > /dev/null 2>&1 || docker network create opscrew-edge > /dev/null
  uploaded="$(sed -n 's/^x-opscrew-edge-version: //p' edge/compose.yaml)"
  current="$(sed -n 's/^x-opscrew-edge-version: //p' "$EDGE_DIR"/compose.yaml 2> /dev/null || true)"
  proxy="$(sed -n 's/^x-opscrew-edge-proxy: //p' "$EDGE_DIR"/compose.yaml 2> /dev/null || true)"
  rm -f .edge.previous
  if [ -n "$proxy" ] && [ "$proxy" != caddy ]; then
    echo '::notice::OpsCrew switches this server'\''s proxy from nginx to Caddy (target.edge in opscrew/plan.yaml). kamal-proxy and the apps keep running; the sites stop for a few seconds while Caddy starts, and hostnames not proxied by Cloudflare have no HTTPS for under a minute while Caddy gets their certificates.'
    cp "$EDGE_DIR"/compose.yaml .edge.previous
    cp edge/compose.yaml "$EDGE_DIR"/compose.yaml
  elif [ "$uploaded" -gt "${current:-0}" ]; then
    cp edge/compose.yaml "$EDGE_DIR"/compose.yaml
    echo "OpsCrew's shared edge on this server is now version $uploaded."
  elif [ "$uploaded" -eq "${current:-0}" ] && ! cmp -s edge/compose.yaml "$EDGE_DIR"/compose.yaml; then
    cp edge/compose.yaml "$EDGE_DIR"/compose.yaml
    echo "OpsCrew's shared edge on this server now has this app's settings (its ports, and the Cloudflare addresses it trusts)."
  elif [ "$uploaded" -lt "${current:-0}" ]; then
    echo "The server's shared edge (version $current) is newer than this app's ($uploaded), so it stays."
  fi
  for f in origin.pem origin.key pull.pem; do
    if [ -f "$EDGE_DIR"/tls/shop/$f ]; then mv -f "$EDGE_DIR"/tls/shop/$f "$EDGE_DIR"/tls/shop/$f.previous; else rm -f "$EDGE_DIR"/tls/shop/$f.previous; fi
  done
  rm -f .site.previous .additions.previous
  if [ -f "$EDGE_DIR"/sites/shop.caddy ]; then cp "$EDGE_DIR"/sites/shop.caddy .site.previous; fi
  if [ -f "$EDGE_DIR"/sites/shop.additions ]; then cp "$EDGE_DIR"/sites/shop.additions .additions.previous; fi
  cp edge/sites/shop.caddy "$EDGE_DIR"/sites/shop.caddy
  rm -f "$EDGE_DIR"/sites/shop.additions
  if ! edge up -d --wait --remove-orphans || ! edge exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile < /dev/null; then
    if [ "${_switch_mode:-}" = rolling ]; then
      if [ -n "${old:-}" ]; then
        _old_first="$(printf '%s' "$old" | awk '{print $1}')"
        _old_name="$(docker inspect --format '{{.Name}}' "$_old_first" 2> /dev/null || true)"
        if [ -n "$_old_name" ]; then
          docker compose exec -T app-proxy kamal-proxy deploy shop --target "${_old_name#/}:3000" --host example.com --health-check-path '/api/health' --deploy-timeout 60s --drain-timeout 30s --target-timeout 300s < /dev/null > /dev/null 2>&1 || true
        fi
      else
        docker compose exec -T app-proxy kamal-proxy remove shop < /dev/null > /dev/null 2>&1 || true
      fi
      if [ -n "${new:-}" ]; then docker rm -f "$new" > /dev/null 2>&1 || true; fi
    fi
    if [ -f .site.previous ]; then cp .site.previous "$EDGE_DIR"/sites/shop.caddy; else rm -f "$EDGE_DIR"/sites/shop.caddy; fi
    if [ -f .additions.previous ]; then cp .additions.previous "$EDGE_DIR"/sites/shop.additions; else rm -f "$EDGE_DIR"/sites/shop.additions; fi
    for f in origin.pem origin.key pull.pem; do
      if [ -f "$EDGE_DIR"/tls/shop/$f.previous ]; then mv -f "$EDGE_DIR"/tls/shop/$f.previous "$EDGE_DIR"/tls/shop/$f; else rm -f "$EDGE_DIR"/tls/shop/$f; fi
    done
    if [ -f .edge.previous ]; then
      cp .edge.previous "$EDGE_DIR"/compose.yaml
      edge up -d --wait --remove-orphans || true
      echo '::error::The switch to Caddy did not work, so the server keeps nginx as its proxy.'
    fi
    echo '::error::OpsCrew'\''s shared edge on the server (Caddy and kamal-proxy, in '"$EDGE_DIR"') did not start or did not accept this app'\''s site (opscrew/runtime/edge/sites/shop.caddy), so the new version was not started, the previous version keeps serving and Caddy keeps the site it had. The error is above: fix its cause (for example a port another program uses, or a hostname another app on the server serves) and push again.'
    exit 1
  fi
  rm -f "$EDGE_DIR"/sites/shop.conf
  rm -rf "$EDGE_DIR"/tls/shop
) 9> "$EDGE_DIR"/.lock
}
if [ "$MODE" = deploy ] && [ -f .move.waiting ] && [ "$(cat .move.waiting)" != copied ]; then
  _switch_mode=""; old=""; new=""
  docker network inspect opscrew-edge > /dev/null 2>&1 || docker network create opscrew-edge > /dev/null
  docker compose up -d --no-deps app-proxy
  install_edge
  docker compose up --no-start --no-deps app
  printf 'APP_IMAGE=%s\n' "$APP_IMAGE" > .env
  echo "waiting $APP_IMAGE" > .start.outcome
  echo '::notice::A move to this server copies the app'\''s data here first (opscrew retarget), so this deploy pulled the image and started only the app'\''s services. The release command, the app, its workers and cron start after the copy.'
  exit 0
fi
if [ "$MODE" = deploy ] && [ -f .move.waiting ]; then echo '::notice::A move to this server copied the app'\''s data here (opscrew retarget), so this deploy starts the app on it. opscrew retarget checks the app on this server: its domain still leads to the server the app moves from.'; fi
if crontab -l 2> /dev/null | grep -q ' # opscrew-snapshots shop$'; then crontab -l | grep -v ' # opscrew-snapshots shop$' | crontab -; fi
if [ "$MODE" = deploy ] && [ -n "$running" ] && [ "$running" != "$target" ]; then
  OPSCREW_SNAPSHOT_FUNCTIONS=1 . ./snapshot.sh
  snap=0
  snapshot_cmd_take release > /dev/null || snap=$?
  if [ "$snap" -eq 1 ]; then
    printf '::error::The snapshot of the data before this release failed, so the new version was not started and the previous version keeps serving. The copies'\'' output stays on the server in %s/.snapshots/snapshot.log (it can quote data from the database, so it is not printed here; opscrew/RUNBOOK.md has the SSH command). Fix its cause and push again, or set deploy.snapshots: false in opscrew/plan.yaml to deploy without snapshots.\n' "$APPS_DIR"/shop
    exit 1
  fi
  if [ "$snap" -eq 2 ]; then
    printf '::warning::The disk that holds %s has less than 1 GiB or 10%% free, so OpsCrew takes no snapshot of the data this time, and a rollback can'\''t restore it to this moment. Free some space, or keep fewer snapshots (deploy.keepSnapshots in opscrew/plan.yaml).\n' "$APPS_DIR"/shop
  fi
  if [ "$snap" -eq 0 ]; then
    echo 'OpsCrew took a snapshot of the data before this release: a rollback to the previous version can restore it.'
  fi
fi
for service in mailer reports; do
  if [ -n "$(docker compose ps -q "$service")" ]; then echo "$service"; fi
done > .processes.previous
if [ "$database" != keep ]; then
  if [ -z "$running" ] || [ "$running" = "$target" ]; then
    echo '::error::The server'\''s .env names no other version by its image digest, so OpsCrew can'\''t save its database before changing it, and the rollback changed nothing. Run opscrew rollback again and keep the database as it is.'
    exit 1
  fi
  OPSCREW_SNAPSHOT_FUNCTIONS=1 . ./snapshot.sh
  if [ "$database" = snapshot ] && ! snapshot_complete "$target"; then
    echo '::error::The snapshot this rollback was approved to restore is no longer complete on the server (in .snapshots), so the rollback changed nothing. Run opscrew rollback again to choose again.'
    exit 1
  fi
  echo 'The rollback changes the database: the app'\''s requests wait, and the app stops until the earlier version starts.'
  saved=""
  before="$(sed -n 's/^APP_IMAGE=//p' .env)"
  (umask 077; printf 'target=%s\nAPP_IMAGE=%s\nsaved=%s\nchanged=%s\n' "$target" "$before" "$saved" 0 > .database.changed)
  trap 'docker compose exec -T app-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true; docker logout ghcr.io > /dev/null 2>&1' EXIT
  docker compose exec -T app-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s < /dev/null > /dev/null 2>&1 || true
  docker compose stop app mailer reports
  parts=""
  case "$database" in
    snapshot) parts="$(snapshot_parts "$target")" ;;
  esac
  if [ -n "$parts" ]; then
    snap=0
    snapshot_take "$running" release "$running" $parts || snap=$?
    if [ "$snap" -eq 1 ]; then
      printf '::error::OpsCrew could not save the current database before changing it, so the rollback changed nothing and the running version starts again. The output of the dumps and restores stays on the server in %s/.snapshots/snapshot.log (it can quote data from the database, so it is not printed here; opscrew/RUNBOOK.md has the SSH command). Fix the cause and run opscrew rollback again, or keep the database as it is.\n' "$APPS_DIR"/shop
      rm -f .database.changed; docker compose start app $(cat .processes.previous 2> /dev/null || true); exit 1
    fi
    if [ "$snap" -eq 2 ]; then
      echo '::error::The server has too little free disk to save the current database before changing it, so the rollback changed nothing and the running version starts again. Free some space and run opscrew rollback again.'
      rm -f .database.changed; docker compose start app $(cat .processes.previous 2> /dev/null || true); exit 1
    fi
    saved="$running"
  fi
  (umask 077; printf 'target=%s\nAPP_IMAGE=%s\nsaved=%s\nchanged=%s\n' "$target" "$before" "$saved" 1 > .database.changed)
  failed=0
  case "$database" in
    snapshot)
      what="Restoring the snapshot of the database"
      if snapshot_restore "$target" $parts; then
        echo "OpsCrew restored the database from the snapshot taken $(cat .snapshots/"$target"/taken)."
      else
        failed=1
      fi ;;
  esac
  if [ "$failed" -ne 0 ]; then
    if snapshot_restore "$saved" $parts; then
      printf '::error::%s failed, so OpsCrew put the database back as it was before the rollback, and the running version starts again: the rollback changed nothing. The output of the dumps and restores stays on the server in %s/.snapshots/snapshot.log (it can quote data from the database, so it is not printed here; opscrew/RUNBOOK.md has the SSH command). Fix the cause and run opscrew rollback again.\n' "$what" "$APPS_DIR"/shop
      rm -f .database.changed; docker compose start app $(cat .processes.previous 2> /dev/null || true); exit 1
    fi
    printf '::error::%s failed, and putting the database back as it was before the rollback failed too, so it may be partly changed, and no version of the app starts on it. Its copy from before the rollback stays in %s/.snapshots/%s: the rollback step tries once more to restore it. The output of the dumps and restores stays on the server in %s/.snapshots/snapshot.log (it can quote data from the database, so it is not printed here; opscrew/RUNBOOK.md has the SSH command).\n' "$what" "$APPS_DIR"/shop "$saved" "$APPS_DIR"/shop
    exit 1
  fi
fi
if [ "$database" = keep ]; then
  docker network inspect opscrew-edge > /dev/null 2>&1 || docker network create opscrew-edge > /dev/null
  docker compose up -d --no-deps app-proxy
  old="$(docker compose ps -aq app | tr '\n' ' ')"
  docker compose up -d --no-deps --no-recreate --remove-orphans --scale "app=$(( $(echo $old | wc -w) + 1 ))" app
  new=""
  for id in $(docker compose ps -aq app); do
    case " $old " in *" $id "*) ;; *) new="$id" ;; esac
  done
  name="$(docker inspect --format '{{.Name}}' "$new")"
  if ! docker compose exec -T app-proxy kamal-proxy deploy shop --target "${name#/}:3000" --host example.com --health-check-path '/api/health' --deploy-timeout 60s --drain-timeout 30s --target-timeout 300s < /dev/null; then
    keep_failed app "$new" health
    echo '::error::The new version did not pass its health check (GET /api/health on port 3000) within 60 seconds, so OpsCrew removed it. It received no traffic: the previous version keeps serving. Its last lines are kept on the server: `opscrew logs --failed`. Check that the app listens on port 3000 (app.port in opscrew/plan.yaml, passed to the app as PORT) and answers /api/health. It was built from Dockerfile; to let OpsCrew choose a builder, run opscrew design, opscrew adapt and opscrew provision.'
    docker rm -f "$new" > /dev/null
    exit 1
  fi
  _switch_mode=rolling
  install_edge
  _switch_mode=""
  printf 'APP_IMAGE=%s\n' "$APP_IMAGE" > .env
  for id in $old; do
    docker stop "$id" > /dev/null
    docker rm "$id" > /dev/null
  done
  edge exec -T kamal-proxy kamal-proxy remove shop < /dev/null > /dev/null 2>&1 || true
else
  docker network inspect opscrew-edge > /dev/null 2>&1 || docker network create opscrew-edge > /dev/null
  docker compose up -d --no-deps app-proxy
  _edge_installed=""
  if docker compose exec -T app-proxy kamal-proxy list < /dev/null 2> /dev/null | grep -Eq '(^|[[:space:]])shop([[:space:]]|$)'; then
    install_edge
    _edge_installed=1
  fi
  trap 'docker compose exec -T app-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true; docker logout ghcr.io > /dev/null 2>&1' EXIT
  docker compose exec -T app-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s < /dev/null > /dev/null 2>&1 || true
  printf 'APP_IMAGE=%s\n' "$APP_IMAGE" > .env
  docker compose up -d --no-deps --remove-orphans app
  new="$(docker compose ps -aq app)"
  name="$(docker inspect --format '{{.Name}}' "$new")"
  if ! docker compose exec -T app-proxy kamal-proxy deploy shop --target "${name#/}:3000" --host example.com --health-check-path '/api/health' --deploy-timeout 60s --drain-timeout 30s --target-timeout 300s < /dev/null; then
    keep_failed app "$new" health
    echo '::error::The new version did not pass its health check (GET /api/health on port 3000) within 60 seconds, so OpsCrew removed it. Its last lines are kept on the server: `opscrew logs --failed`. Check that the app listens on port 3000 (app.port in opscrew/plan.yaml, passed to the app as PORT) and answers /api/health. It was built from Dockerfile; to let OpsCrew choose a builder, run opscrew design, opscrew adapt and opscrew provision.'
    docker rm -f "$new" > /dev/null
    exit 1
  fi
  if [ -z "$_edge_installed" ]; then
    install_edge
  fi
  docker compose exec -T app-proxy kamal-proxy resume shop < /dev/null
  edge exec -T kamal-proxy kamal-proxy remove shop < /dev/null > /dev/null 2>&1 || true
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
REMOTE
{
  ssh "${ssh_opts[@]}" "deploy@${HOST}" sh -s -- "$IMAGE" "$MODE" < "$RUNNER_TEMP/opscrew-start.sh"
} | tee "$RUNNER_TEMP/opscrew-start.out"
if grep -qxF '::notice::A move to this server copies the app'\''s data here first (opscrew retarget), so this deploy pulled the image and started only the app'\''s services. The release command, the app, its workers and cron start after the copy.' "$RUNNER_TEMP/opscrew-start.out"; then echo "waiting=true" >> "$GITHUB_OUTPUT"; fi
if grep -qxF '::notice::A move to this server copied the app'\''s data here (opscrew retarget), so this deploy starts the app on it. opscrew retarget checks the app on this server: its domain still leads to the server the app moves from.' "$RUNNER_TEMP/opscrew-start.out"; then echo "moved=true" >> "$GITHUB_OUTPUT"; fi
ssh "${ssh_opts[@]}" "deploy@${HOST}" 'umask 077 && mkdir -p /srv/apps/shop/.controllers && cat > /srv/apps/shop/.controllers/start.sh.new && chmod 700 /srv/apps/shop/.controllers/start.sh.new && mv -f /srv/apps/shop/.controllers/start.sh.new /srv/apps/shop/.controllers/start.sh' < "$RUNNER_TEMP/opscrew-start.sh" || echo "::warning::The deploy succeeded, but OpsCrew could not save the kept start script (.controllers/start.sh) on the server. The next deploy will try again."
