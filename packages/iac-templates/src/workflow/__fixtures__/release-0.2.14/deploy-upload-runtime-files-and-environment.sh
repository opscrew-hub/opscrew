# opscrew: generator=0.2.14 template=deploy-steps@2 digest=sha256:4d8ef1aed7100b0cbf0b67b70fc4ba771dc4f7aa4c6bfe5c03afeebee980dde8
set -euo pipefail
ssh_opts=(-i ~/.ssh/opscrew -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20)
hold="$(ssh "${ssh_opts[@]}" "deploy@${HOST}" 'if [ -f /srv/apps/shop/.snapshots/.held ]; then echo held $(cat /srv/apps/shop/.snapshots/.held); fi')"
if [[ "$hold" == held* ]]; then
  case "$hold" in "held rotation "*) printf '::error::OpsCrew changed nothing on the server: a credential rotation holds the app (the rotation of the plan %s), so its services may have new values the app does not use yet: finish the rotation with opscrew rotate, or put the old values back with opscrew rotate --undo, then try again.\n' "${hold#held rotation }" ;; *) printf '::error::OpsCrew changed nothing on the server: a restore holds the app (.snapshots/.held in its folder), so its data may be partly restored: finish the restore with opscrew restore <copy>, or run sh snapshot.sh resume in the app'\''s folder as the deploy user, then try again.\n' ;; esac
  exit 1
fi
if [[ "${MODE:-deploy}" != rollback ]]; then
  _paused="$(ssh "${ssh_opts[@]}" "deploy@${HOST}" 'if [ -f /srv/apps/shop/.controllers/paused ]; then echo paused; dd if=/srv/apps/shop/.controllers/paused bs=4096 count=1 2> /dev/null || true; fi')"
  case "$_paused" in
    paused*)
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
      _pause_raw="${_paused#paused}"
      unset _paused
      _pause_vals="$(printf '%s\n' "$_pause_raw" | awk 'function pick(pat, s,   m) {   if (match(s, pat)) { m = substr(s, RSTART, RLENGTH); sub(/^"[^"]+"[ \t\r\n]*:[ \t\r\n]*"/, "", m); sub(/"$/, "", m); sub(/\r$/, "", m); return m }   return "" } { buf = buf "\n" $0 } END {   f = pick("\"(fromDigest|from)\"[ \t\r\n]*:[ \t\r\n]*\"[^\"]+\"", buf);   t = pick("\"(toDigest|to)\"[ \t\r\n]*:[ \t\r\n]*\"[^\"]+\"", buf);   a = pick("\"(pausedAt|at|since|time)\"[ \t\r\n]*:[ \t\r\n]*\"[^\"]+\"", buf);   if (f == "" && match(buf, /\n(fromDigest|from)=[^\n]+/)) { f = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", f); sub(/\r$/, "", f) }   if (t == "" && match(buf, /\n(toDigest|to)=[^\n]+/)) { t = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", t); sub(/\r$/, "", t) }   if (a == "" && match(buf, /\n(pausedAt|at|since|time)=[^\n]+/)) { a = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", a); sub(/\r$/, "", a) }   printf "%s\n%s\n%s\n", f, t, a }' 2> /dev/null || true)"
      unset _pause_raw
      _pause_from="$(printf '%s\n' "$_pause_vals" | sed -n '1p')"
      _pause_to="$(printf '%s\n' "$_pause_vals" | sed -n '2p')"
      _pause_at="$(printf '%s\n' "$_pause_vals" | sed -n '3p')"
      unset _pause_vals
      _pause_digest "$_pause_from" || _pause_from=""
      _pause_digest "$_pause_to" || _pause_to=""
      _pause_time "$_pause_at" || _pause_at=""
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
      ;;
  esac
fi
ssh "${ssh_opts[@]}" "deploy@${HOST}" 'mkdir -p /srv/apps/shop'
scp -r "${ssh_opts[@]}" opscrew/runtime/compose.yaml opscrew/runtime/edge "deploy@${HOST}:/srv/apps/shop/"
printf '%s\n' "${OPSCREW_APP_ENV:-}" | ssh "${ssh_opts[@]}" "deploy@${HOST}" 'umask 077 && cat > /srv/apps/shop/app.env'
printf '%s\n' "${OPSCREW_SERVICE_DB_ENV:-}" | ssh "${ssh_opts[@]}" "deploy@${HOST}" 'umask 077 && cat > /srv/apps/shop/db.env'
ssh "${ssh_opts[@]}" "deploy@${HOST}" 'umask 077 && cat > /srv/apps/shop/snapshot.sh.new && mv -f /srv/apps/shop/snapshot.sh.new /srv/apps/shop/snapshot.sh' <<'SNAPSHOT'
# OpsCrew's snapshots of shop's data on the app's server, generated from opscrew/plan.yaml; each deploy uploads it.
#   sh snapshot.sh take <manual|release|scheduled> [--skip <service>]... [--stop <service>]... [--id <id>] [--version sha256:<hex>]
#   sh snapshot.sh restore <id> [--only <service>] [--no-wait <service>]...
#   sh snapshot.sh hold
#   sh snapshot.sh resume
#   sh snapshot.sh drill [<id>] [--only <service>] [--keep]
#   sh snapshot.sh drill --remove
#   sh snapshot.sh drill scheduled
#   sh snapshot.sh list
#   sh snapshot.sh delete <id>
#   sh snapshot.sh offsite <id>
APPS_DIR="${OPSCREW_APPS_DIR:-/srv/apps}"
EDGE_DIR="${OPSCREW_EDGE_DIR:-/srv/edge}"
set -eu
cd "$APPS_DIR"/shop
edge() { docker compose -p opscrew-edge -f "$EDGE_DIR"/compose.yaml "$@"; }
SNAPSHOT_PARTS='db'
SNAPSHOT_ONLINE='db'
part_file() {
  case "$1" in
    db)
      echo db.dump
      ;;
    *) return 1 ;;
  esac
}
part_kind() {
  case "$1" in
    db)
      echo postgres
      ;;
    *) return 1 ;;
  esac
}
part_image() {
  case "$1" in
    db)
      echo 'postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb'
      ;;
    *) return 1 ;;
  esac
}
snapshot_room() {
  if df -Pk . | awk 'NR == 2 { exit !($4 >= 1048576 && $4 * 10 >= $2) }'; then return 0; fi
  rm -rf .snapshots/*.partial .snapshots/*.taking
  return 1
}
snapshot_run() {
  (umask 077; docker compose run --rm --no-deps -T --user "$(id -u):$(id -g)" -v "$APPS_DIR"/shop/.snapshots/"$1":/snapshot:"$2" --entrypoint sh "$3" -c "$4" < /dev/null >> .snapshots/snapshot.log 2>&1)
}
snapshot_box() {
  _box="$(docker compose ps -aq "$2")"
  [ -n "$_box" ] || return 1
  docker run --rm -i --network none --volumes-from "$_box:$1" busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4 sh -c "$3" 2>> .snapshots/snapshot.log
}
snapshot_stop() {
  docker compose stop -t 120 "$1" >> .snapshots/snapshot.log 2>&1 || return 1
  for _stopped in $(docker compose ps -aq "$1"); do
    case "$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$_stopped")" in
      "exited 137") return 1 ;;
      "exited "* | "created "*) ;;
      *) return 1 ;;
    esac
  done
}
snapshot_start() {
  case " ${SNAPSHOT_NO_WAIT:-} " in
    *" $1 "*) docker compose up -d --no-deps --no-recreate "$1" >> .snapshots/snapshot.log 2>&1 ;;
    *) docker compose up -d --no-deps --no-recreate --wait "$1" >> .snapshots/snapshot.log 2>&1 ;;
  esac
}
snapshot_tar() {
  _ran="$(docker compose ps -q "$1")"
  _copied=1
  if [ -n "$_ran" ]; then
    _tar_service="$1"
    trap 'snapshot_start "$_tar_service"' EXIT
    trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
  fi
  if ! snapshot_stop "$1"; then
    printf '%s did not stop cleanly within 120 seconds (Docker killed it when the time ran out, or it ran out of memory), so OpsCrew did not copy its files.\n' "$1" >&2
  elif snapshot_box ro "$1" "tar -C / -cf - $3" < /dev/null > .snapshots/"$2"/"$1".tar; then
    _copied=0
  fi
  if [ -n "$_ran" ] && ! snapshot_start "$1"; then
    trap - EXIT HUP INT TERM
    printf '%s did not start again after its copy. Its output is in %s/.snapshots/snapshot.log; start it with docker compose up -d %s in %s.\n' "$1" "$APPS_DIR"/shop "$1" "$APPS_DIR"/shop >&2
    return 1
  fi
  trap - EXIT HUP INT TERM
  return "$_copied"
}
snapshot_untar() {
  docker compose stop -t 120 "$1" >> .snapshots/snapshot.log 2>&1 || return 1
  snapshot_box rw "$1" "$3" < .snapshots/"$2"/"$1".tar || return 1
  snapshot_start "$1"
}
part_take() {
  case "$1" in
    db)
      snapshot_run "$2" rw db 'umask 077 && export PGPASSWORD="$POSTGRES_PASSWORD" && pg_dump -h db -U app -Fc -f /snapshot/db.dump app'
      ;;
    *) return 1 ;;
  esac
}
part_restore() {
  case "$1" in
    db)
      snapshot_run "$2" ro db 'umask 077 && export PGPASSWORD="$POSTGRES_PASSWORD" && psql -X -q -h db -U app -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app" && pg_restore -h db -U app -d app --no-owner --single-transaction /snapshot/db.dump'
      ;;
    *) return 1 ;;
  esac
}
snapshot_running() {
  if [ -f .env ]; then
    sed -n 's/^APP_IMAGE=.*@sha256:\([0-9a-f]\{64\}\)$/\1/p' .env
  elif [ -f .running ]; then
    sed -n 's/^[^=]*@sha256:\([0-9a-f]\{64\}\)$/\1/p' .running
  fi
}
snapshot_version() {
  _version="$(snapshot_running)"
  if [ -z "$_version" ] && [ -f .env ]; then
    _version_image="$(sed -n 's/^APP_IMAGE=//p' .env)"
    case "$_version_image" in
      "" | *@sha256:*) ;;
      *) _version="$(docker image inspect --format '{{.Id}}' "$_version_image" 2> /dev/null | sed -n 's/^sha256:\([0-9a-f]\{64\}\)$/\1/p')" ;;
    esac
  fi
  echo "$_version"
}
snapshot_about() {
  _about_version=""
  if [ -n "$4" ]; then _about_version="sha256:$4"; fi
  printf '{"id":"%s","kind":"%s","taken":"%s","version":"%s","services":[' "$1" "$2" "$3" "$_about_version"
  _about_folder="$5"
  shift 5
  _about_sep=""
  for _about_part in $SNAPSHOT_PARTS; do
    printf %s "$_about_sep"
    _about_sep=","
    case " $* " in
      *" $_about_part "*)
        _about_file="$(part_file "$_about_part")"
        _about_image="$(part_image "$_about_part")"
        if [ -n "$_about_image" ]; then _about_image=",\"image\":\"$_about_image\""; fi
        _about_generation=""
        case " $SNAPSHOT_ONLINE " in *" $_about_part "*) ;; *) if [ -f .snapshots/generations ]; then _about_generation="$(awk -v s="$_about_part" '$1 == s && $2 ~ /^[1-9][0-9]*$/ { g = $2 } END { if (g != "") print g }' .snapshots/generations)"; fi ;; esac
        if [ -n "$_about_generation" ]; then _about_generation=",\"generation\":$_about_generation"; fi
        printf '{"name":"%s","kind":"%s","file":"%s","size":%s%s%s}' "$_about_part" "$(part_kind "$_about_part")" "$_about_file" "$(wc -c < "$_about_folder/$_about_file" | tr -d ' ')" "$_about_image" "$_about_generation" ;;
      *) printf '{"name":"%s","kind":"%s","skipped":true}' "$_about_part" "$(part_kind "$_about_part")" ;;
    esac
  done
  printf ']}\n'
}
snapshot_take() {
  _take_id="$1"; _take_kind="$2"; _take_version="$3"; shift 3
  _take_folder="$_take_id.partial"
  if [ "$_take_kind" = manual ]; then _take_folder="$_take_id.taking"; fi
  _take_in=.snapshots/"$_take_folder"
  (umask 077 && mkdir -p .snapshots && rm -rf .snapshots/*.partial .snapshots/*.taking && mkdir "$_take_in" && : > .snapshots/snapshot.log) || return 1
  snapshot_room || return 2
  _take_done=""
  for _take_part in "$@"; do
    _take_rc=0
    (umask 077; part_take "$_take_part" "$_take_folder") || _take_rc=$?
    if [ "$_take_rc" -eq 3 ]; then
      rm -f "$_take_in"/"$(part_file "$_take_part")"
    elif [ "$_take_rc" -ne 0 ]; then
      printf 'The copy of %s failed.\n' "$_take_part" >&2
      rm -rf "$_take_in"
      return 1
    else
      _take_done="$_take_done $_take_part"
    fi
    snapshot_room || return 2
  done
  _taken="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  (umask 077 && echo "$_taken" > "$_take_in"/taken && snapshot_about "$_take_id" "$_take_kind" "$_taken" "$_take_version" "$_take_in" $_take_done > "$_take_in"/about.json) || return 1
  rm -rf .snapshots/"$_take_id" && mv "$_take_in" .snapshots/"$_take_id"
}
snapshot_complete() {
  [ -f .snapshots/"$1"/about.json ] || return 1
  for _complete_file in $(grep -o '"file":"[^"]*"' .snapshots/"$1"/about.json | cut -d '"' -f 4); do
    [ -f .snapshots/"$1"/"$_complete_file" ] || return 1
  done
}
snapshot_parts() {
  for _listed in $SNAPSHOT_PARTS; do
    if [ -f .snapshots/"$1"/"$(part_file "$_listed")" ]; then echo "$_listed"; fi
  done
}
snapshot_restore() {
  _restore_id="$1"; shift
  if [ "$#" -eq 0 ]; then set -- $(snapshot_parts "$_restore_id"); fi
  for _restore_part in "$@"; do
    part_restore "$_restore_part" "$_restore_id" || return 1
  done
}
snapshot_usage() {
  echo 'Usage: sh snapshot.sh take <manual|release|scheduled> [--skip <service>]... [--stop <service>]... [--id <id>] [--version sha256:<hex>] | restore <id> [--only <service>] [--no-wait <service>]... | hold | resume | drill [<id>] [--only <service>] [--keep] | drill --remove | drill scheduled | list | delete <id> | offsite <id>' >&2
}
snapshot_id() {
  case "$1" in
    "" | *[!0-9A-Za-z]*) echo 'A snapshot'\''s id has only letters and digits.' >&2; return 1 ;;
  esac
}
snapshot_known() {
  case " $SNAPSHOT_PARTS " in *" $1 "*) return 0 ;; esac
  printf '%s is no service with data on the app'\''s server.\n' "$1" >&2
  return 1
}
snapshot_new_id() {
  _new="$(date -u +%Y%m%dT%H%M%SZ)"
  while [ -e .snapshots/"$_new" ]; do sleep 1; _new="$(date -u +%Y%m%dT%H%M%SZ)"; done
  echo "$_new"
}
snapshot_rotation_held() {
  _holder="held $(cat .snapshots/.held 2> /dev/null || true)"
  case "$_holder" in "held rotation "*) printf '%sa credential rotation holds the app (the rotation of the plan %s), so its services may have new values the app does not use yet: finish the rotation with opscrew rotate, or put the old values back with opscrew rotate --undo, then try again.\n' "$1" "${_holder#held rotation }" >&2; return 0 ;; esac
  return 1
}
snapshot_cmd_take() {
  _kind="${1:-}"
  case "$_kind" in manual | release | scheduled) shift ;; *) snapshot_usage; return 1 ;; esac
  if [ "$_kind" = manual ] && snapshot_rotation_held 'OpsCrew took no snapshot: '; then return 1; fi
  case "$_kind" in
    release) _stop='' ;;
    scheduled) _stop='' ;;
    *) _stop="" ;;
  esac
  _skip=""; _id=""; _hex="$(snapshot_version)"
  while [ "$#" -gt 0 ]; do
    [ "$#" -ge 2 ] || { snapshot_usage; return 1; }
    case "$1" in
      --skip) snapshot_known "$2" || return 1; _skip="$_skip $2" ;;
      --stop)
        snapshot_known "$2" || return 1
        case " $SNAPSHOT_ONLINE " in *" $2 "*)
          printf '%s is copied while it runs, so it never stops: leave out --stop %s.\n' "$2" "$2" >&2
          return 1 ;;
        esac
        _stop="$_stop $2" ;;
      --id) snapshot_id "$2" || return 1; _id="$2" ;;
      --version)
        case "$2" in sha256:*) _hex="${2#sha256:}" ;; *) _hex="" ;; esac
        case "$_hex" in *[!0-9a-f]*) _hex="" ;; esac
        if [ "${#_hex}" -ne 64 ]; then
          echo '--version needs an image digest: sha256: and 64 lower-case hexadecimal digits.' >&2
          return 1
        fi ;;
      *) snapshot_usage; return 1 ;;
    esac
    shift 2
  done
  case "$_kind" in
    release)
      if [ -z "$_hex" ]; then
        echo 'No version runs here by its image digest (the app'\''s .env, or .running on an extra server), and no --version names one, so there is no release to take a snapshot of.' >&2
        return 1
      fi
      _id="${_id:-$_hex}" ;;
    scheduled)
      echo 'Scheduled snapshots are off (snapshots.schedule in opscrew/plan.yaml).' >&2
      return 1 ;;
    *)
      if [ -n "$_id" ] && [ -e .snapshots/"$_id" ]; then
        printf 'There is already a snapshot %s on the app'\''s server.\n' "$_id" >&2
        return 1
      fi
      _id="${_id:-$(snapshot_new_id)}" ;;
  esac
  _parts=""
  for _each in $SNAPSHOT_PARTS; do
    case " $_skip " in *" $_each "*) continue ;; esac
    case " $SNAPSHOT_ONLINE $_stop " in *" $_each "*) _parts="$_parts $_each"; continue ;; esac
    case "$_kind" in
      manual) printf '%s was left out: it must stop for its copy. Name it with --stop %s to stop it for its copy.\n' "$_each" "$_each" >&2 ;;
      release) printf '%s was left out of the snapshot before this release: it must stop for its copy. Name it in deploy.snapshotStop in opscrew/plan.yaml to copy it before each release.\n' "$_each" >&2 ;;
      scheduled) printf '%s was left out of the scheduled snapshot: it must stop for its copy. Name it in snapshots.schedule.stop in opscrew/plan.yaml to copy it on the schedule.\n' "$_each" >&2 ;;
    esac
  done
  _rc=0
  snapshot_take "$_id" "$_kind" "$_hex" $_parts || _rc=$?
  if [ "$_rc" -eq 2 ]; then
    printf 'The disk that holds %s has less than 1 GiB or 10%% free, so OpsCrew took no snapshot. Free some space, or delete snapshots you no longer need (opscrew snapshot delete).\n' "$APPS_DIR"/shop >&2
    return 2
  fi
  if [ "$_rc" -ne 0 ]; then
    printf 'OpsCrew took no snapshot. The output of the copies stays on the server in %s/.snapshots/snapshot.log (it can quote data, so it is not printed here).\n' "$APPS_DIR"/shop >&2
    return 1
  fi
  case "$_kind" in
    release)
      for _each in .snapshots/*/taken; do
        _folder="${_each%/taken}"
        case "${_folder#.snapshots/}" in *[!0-9a-f]*) continue ;; esac
        if [ -f "$_each" ]; then echo "$(cat "$_each") $_folder"; fi
      done | sort -r | sed '1,3d' | while read -r _ _folder; do rm -rf "$_folder"; done
      ;;
  esac
  echo "$_id"
}
snapshot_cmd_restore() {
  [ "$#" -ge 1 ] || { snapshot_usage; return 1; }
  _id="$1"
  shift
  snapshot_id "$_id" || return 1
  _only=""; _nowait=""
  while [ "$#" -gt 0 ]; do
    [ "$#" -ge 2 ] || { snapshot_usage; return 1; }
    snapshot_known "$2" || return 1
    case "$1" in
      --only) [ -z "$_only" ] || { snapshot_usage; return 1; }; _only="$2" ;;
      --no-wait) _nowait="$_nowait $2" ;;
      *) snapshot_usage; return 1 ;;
    esac
    shift 2
  done
  if [ ! -f .restore-snapshot ]; then
    echo 'A restore needs its one-time approval on this server (.restore-snapshot), which opscrew restore writes once you approve it, so nothing was changed. Run opscrew restore.' >&2
    return 1
  fi
  approved=""; choice=""; expiry=""; kept=""
  read -r approved choice expiry kept < .restore-snapshot || true
  rm -f .restore-snapshot
  if [ "$approved" != "$_id" ] || [ "$choice" != "${_only:--}" ]; then
    echo 'The one-time approval on this server (.restore-snapshot) is for another restore, so OpsCrew removed it and changed nothing. Run opscrew restore again.' >&2
    return 1
  fi
  case "$expiry" in "" | *[!0-9]* | ???????????*) expiry=0 ;; esac
  if [ "$expiry" -le "$(date +%s)" ]; then
    echo 'The one-time approval of this restore expired before it started, so nothing was changed. Run opscrew restore again.' >&2
    return 1
  fi
  if snapshot_rotation_held 'OpsCrew changed nothing: '; then return 1; fi
  if ! snapshot_complete "$_id"; then
    printf 'The snapshot %s is not complete on this server, so nothing was changed.\n' "$_id" >&2
    return 1
  fi
  if [ -z "$_only" ]; then
    _parts="$(snapshot_parts "$_id")"
  elif [ -f .snapshots/"$_id"/"$(part_file "$_only")" ]; then
    _parts="$_only"
  else
    printf 'The snapshot %s holds no copy of %s, so nothing was changed.\n' "$_id" "$_only" >&2
    return 1
  fi
  _held=""; if [ -f .snapshots/.held ]; then _held=1; fi
  _starts=", and the app starts again"
  if [ -n "$_held" ]; then _starts=", and the app stays stopped while opscrew restore holds it"; fi
  printf 'OpsCrew restores the snapshot %s: the app'\''s requests wait, and the app stops until its data is back.\n' "$_id" >&2
  if [ -z "$_held" ]; then
    if [ -n "$(docker compose ps -q app)" ]; then
      for service in mailer reports; do
        if [ -n "$(docker compose ps -q "$service")" ]; then echo "$service"; fi
      done > .processes.previous
    fi
    trap 'docker compose exec -T app-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true' EXIT
    docker compose exec -T app-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s < /dev/null > /dev/null 2>&1 || true
  fi
  docker compose stop app mailer reports
  _saved="$(snapshot_new_id)"
  _rc=0
  snapshot_take "$_saved" manual "$(snapshot_version)" $_parts || _rc=$?
  if [ "$_rc" -ne 0 ]; then
    if [ -z "$_held" ]; then docker compose start app $(cat .processes.previous 2> /dev/null || true); fi
    if [ "$_rc" -eq 2 ]; then
      printf 'The disk that holds %s has too little free space to copy the current data before the restore, so nothing was changed. Free some space and run opscrew restore again.\n' "$APPS_DIR"/shop >&2
    else
      printf 'OpsCrew could not copy the current data before the restore, so nothing was changed. The output of the copies and restores stays on the server in %s/.snapshots/snapshot.log (it can quote data, so it is not printed here).\n' "$APPS_DIR"/shop >&2
    fi
    return 1
  fi
  echo "saved $_saved"
  SNAPSHOT_NO_WAIT="$_nowait"
  if snapshot_restore "$_id" $_parts; then
    SNAPSHOT_NO_WAIT=""
    if [ -z "$_held" ]; then docker compose start app $(cat .processes.previous 2> /dev/null || true); fi
    printf 'OpsCrew restored the snapshot %s. The data from just before the restore is the snapshot %s.\n' "$_id" "$_saved" >&2
    return 0
  fi
  SNAPSHOT_NO_WAIT=""
  if snapshot_restore "$_saved" $_parts; then
    if [ -z "$_held" ]; then docker compose start app $(cat .processes.previous 2> /dev/null || true); fi
    printf 'Restoring the snapshot %s failed, so OpsCrew put the data back as it was before the restore (the snapshot %s)%s: nothing changed. The output of the copies and restores stays on the server in %s/.snapshots/snapshot.log (it can quote data, so it is not printed here).\n' "$_id" "$_saved" "$_starts" "$APPS_DIR"/shop >&2
    return 1
  fi
  printf 'Restoring the snapshot %s failed, and putting the data back as it was before the restore failed too, so it may be partly changed, and the app was not started. The copy from just before the restore stays in %s/.snapshots/%s: restore it with opscrew restore %s once the cause is fixed. The output of the copies and restores stays on the server in %s/.snapshots/snapshot.log (it can quote data, so it is not printed here).\n' "$_id" "$APPS_DIR"/shop "$_saved" "$_saved" "$APPS_DIR"/shop >&2
  return 5
}
snapshot_cmd_hold() {
  if snapshot_rotation_held 'OpsCrew changed nothing: '; then return 1; fi
  (umask 077 && mkdir -p .snapshots && : > .snapshots/.held)
  if [ -n "$(docker compose ps -q app)" ]; then
    for service in mailer reports; do
      if [ -n "$(docker compose ps -q "$service")" ]; then echo "$service"; fi
    done > .processes.previous
  fi
  docker compose exec -T app-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s < /dev/null > /dev/null 2>&1 || true
  docker compose stop app mailer reports
}
snapshot_cmd_resume() {
  if snapshot_rotation_held 'OpsCrew changed nothing: '; then return 1; fi
  docker compose start app $(cat .processes.previous 2> /dev/null || true)
  docker compose exec -T app-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true
  rm -f .snapshots/.held
}
snapshot_cmd_drill() (
  umask 077
  _drill_id=""; _drill_only=""; _drill_action=drill; _drill_kind=manual; _drill_dir=""; _drill_every=""
  _drill_watch=""; _drill_version=""; _drill_parts=""; _drill_health=""; _drill_tables=""
  _drill_removal=""; _drill_cleaned=no; _drill_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  SNAPSHOT_PARTS='db'
  SNAPSHOT_ONLINE='db'
  part_file() {
    case "$1" in
      db)
        echo db.dump
        ;;
      *) return 1 ;;
    esac
  }
  snapshot_run() {
    (umask 077; docker compose -p shop-drill -f "$_drill_dir"/compose.yaml run --rm --no-deps -T --user "$(id -u):$(id -g)" -v "$APPS_DIR"/shop/.snapshots/"$1":/snapshot:"$2" --entrypoint sh "$3" -c "$4" < /dev/null >> "$_drill_dir"/restore.log 2>&1)
  }
  snapshot_box() {
    _box="$(docker compose -p shop-drill -f "$_drill_dir"/compose.yaml ps -aq "$2")"
    [ -n "$_box" ] || return 1
    docker run --rm -i --network none --volumes-from "$_box:$1" busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4 sh -c "$3" 2>> "$_drill_dir"/restore.log
  }
  snapshot_start() {
    case " ${SNAPSHOT_NO_WAIT:-} " in
      *" $1 "*) docker compose -p shop-drill -f "$_drill_dir"/compose.yaml up -d --no-deps --no-recreate "$1" >> "$_drill_dir"/restore.log 2>&1 ;;
      *) docker compose -p shop-drill -f "$_drill_dir"/compose.yaml up -d --no-deps --no-recreate --wait "$1" >> "$_drill_dir"/restore.log 2>&1 ;;
    esac
  }
  snapshot_untar() {
    docker compose -p shop-drill -f "$_drill_dir"/compose.yaml stop -t 120 "$1" >> "$_drill_dir"/restore.log 2>&1 || return 1
    snapshot_box rw "$1" "$3" < .snapshots/"$2"/"$1".tar || return 1
    snapshot_start "$1"
  }
  part_restore() {
    case "$1" in
      db)
        snapshot_run "$2" ro db 'umask 077 && export PGPASSWORD="$POSTGRES_PASSWORD" && psql -X -q -h db -U app -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app" && pg_restore -h db -U app -d app --no-owner --single-transaction /snapshot/db.dump'
        ;;
      *) return 1 ;;
    esac
  }
  snapshot_complete() {
    [ -f .snapshots/"$1"/about.json ] || return 1
    for _complete_file in $(grep -o '"file":"[^"]*"' .snapshots/"$1"/about.json | cut -d '"' -f 4); do
      [ -f .snapshots/"$1"/"$_complete_file" ] || return 1
    done
  }
  snapshot_parts() {
    for _listed in $SNAPSHOT_PARTS; do
      if [ -f .snapshots/"$1"/"$(part_file "$_listed")" ]; then echo "$_listed"; fi
    done
  }
  snapshot_restore() {
    _restore_id="$1"; shift
    if [ "$#" -eq 0 ]; then set -- $(snapshot_parts "$_restore_id"); fi
    for _restore_part in "$@"; do
      part_restore "$_restore_part" "$_restore_id" || return 1
    done
  }
  generate() {
    case "$1" in
      hex32) od -An -tx1 -N32 /dev/urandom | tr -d ' \n' ;;
      hex64) od -An -tx1 -N64 /dev/urandom | tr -d ' \n' ;;
      b64k32) printf 'base64:%s' "$(head -c 32 /dev/urandom | base64 | tr -d '\n')" ;;
      gk) printf 'GK%s' "$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')" ;;
    esac
  }
  drill_record() {
    _drill_line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $_drill_kind $1 id=${_drill_id:--} version=${_drill_version:--} start=$_drill_start parts=${_drill_parts:--} health=${_drill_health:--} tables=${_drill_tables:--} removal=${_drill_removal:--} cleaned=$_drill_cleaned reason=${2:--}"
    (mkdir -p .snapshots && printf '%s\n' "$_drill_line" >> .snapshots/drills.log) || true
    echo "drill-record $_drill_line"
  }
  drill_skip() {
    case "$1" in
      locked) echo 'OpsCrew skipped this drill: a deploy or a snapshot was running. Nothing was changed.' >&2 ;;
      rotation) echo 'OpsCrew skipped this drill: a credential rotation holds the app. Nothing was changed.' >&2 ;;
      disk) echo 'OpsCrew skipped this drill: the disk has less free space than the snapshot'\''s size and 1 GiB and 10% of the disk. Nothing was changed.' >&2 ;;
      memory) echo 'OpsCrew skipped this drill: the machine has less free memory than the copy'\''s memory limits add up to. Nothing was changed.' >&2 ;;
      kept) echo 'OpsCrew skipped this drill: the copy of an earlier drill, kept with --keep, is still here; opscrew restore --drill --remove removes it. Nothing was changed.' >&2 ;;
      none) echo 'OpsCrew skipped this drill: there is no complete scheduled snapshot here yet. Nothing was changed.' >&2 ;;
    esac
    drill_record skipped "$1"
    exit 3
  }
  drill_remove_all() {
    _drill_ids="$(docker ps -aq --filter "label=com.docker.compose.project=shop-drill" 2> /dev/null)" || return 1
    if [ -n "$_drill_ids" ]; then docker rm -f $_drill_ids > /dev/null 2>&1 || return 1; fi
    _drill_ids="$(docker network ls -q --filter "label=com.docker.compose.project=shop-drill" 2> /dev/null)" || return 1
    if [ -n "$_drill_ids" ]; then docker network rm $_drill_ids > /dev/null 2>&1 || return 1; fi
    _drill_ids="$(docker volume ls -q --filter "label=com.docker.compose.project=shop-drill" 2> /dev/null)" || return 1
    if [ -n "$_drill_ids" ]; then docker volume rm $_drill_ids > /dev/null 2>&1 || return 1; fi
    if [ -e /srv/data/shop-drill ]; then docker run --rm --network none --user 0:0 --entrypoint rm -v /srv/data:/d busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4 -rf /d/shop-drill > /dev/null 2>&1 || return 1; fi
    rm -rf .drill
  }
  drill_left() {
    [ -e .drill ] && return 0
    [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=shop-drill" 2> /dev/null)" ] && return 0
    [ -n "$(docker network ls -q --filter "label=com.docker.compose.project=shop-drill" 2> /dev/null)" ] && return 0
    [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=shop-drill" 2> /dev/null)" ] && return 0
    [ -e /srv/data/shop-drill ] && return 0
    return 1
  }
  drill_kill() {
    _drill_ids="$(docker ps -q --filter "label=com.docker.compose.project=shop-drill" 2> /dev/null || true)"
    if [ -n "$_drill_ids" ]; then docker kill $_drill_ids > /dev/null 2>&1 || true; fi
  }
  drill_cut_off() {
    [ "$(docker network inspect --format '{{.Internal}}' shop-drill_internal 2> /dev/null)" = true ] || return 1
    for _drill_cc in $(docker ps -aq --filter "label=com.docker.compose.project=shop-drill"); do
      [ "$(docker inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}{{range $k, $v := .HostConfig.PortBindings}}port {{end}}' "$_drill_cc")" = "shop-drill_internal " ] || return 1
    done
  }
  drill_timed_out() { [ -f .drill/.timed-out ]; }
  drill_memory() {
    case "$1" in
      db) echo 512 ;;
      *) echo 0 ;;
    esac
  }
  drill_count() {
    case "$1" in
      db) docker compose -p shop-drill -f "$_drill_dir"/compose.yaml exec -T db sh -c 'export PGPASSWORD="$POSTGRES_PASSWORD" && pg_isready -q -h db -U app -d app && psql -X -q -At -h db -U app -d app -c "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema NOT IN ('\''pg_catalog'\'', '\''information_schema'\'')"' < /dev/null 2>> "$_drill_dir"/restore.log ;;
      *) return 1 ;;
    esac
  }
  drill_finish() {
    trap - HUP INT TERM
    if [ -n "$_drill_watch" ]; then
      kill "$_drill_watch" 2> /dev/null || true
      wait "$_drill_watch" 2> /dev/null || true
      _drill_watch=""
    fi
    _drill_result="$1"; _drill_reason="${2:--}"
    if drill_timed_out && [ "$_drill_result" != healthy ]; then _drill_result=failed; _drill_reason=timeout; fi
    if [ "$_drill_action" = keep ] && [ "$_drill_reason" != network ] && [ "$_drill_reason" != timeout ] && [ -d "$_drill_dir" ]; then
      : > "$_drill_dir"/kept
      _drill_removal=kept
    elif drill_remove_all; then
      _drill_removal=removed
    else
      _drill_removal=failed
    fi
    drill_record "$_drill_result" "$_drill_reason"
    case "$_drill_result" in healthy) exit 0 ;; *) exit 2 ;; esac
  }
  if [ "${1:-}" = scheduled ]; then
    [ "$#" -eq 1 ] || { snapshot_usage; exit 1; }
    shift
    _drill_kind=scheduled
    case "$(cat .drill-recipe/schedule 2> /dev/null || true)" in
      weekly) _drill_every=168 ;;
      daily) _drill_every=24 ;;
      *) echo 'There is no schedule of restore drills here (.drill-recipe/schedule), so nothing was changed. opscrew snapshot drill schedule on, then opscrew provision, puts it here.' >&2; exit 1 ;;
    esac
    if [ $(( $(date +%s) / 3600 % _drill_every )) -ne 3 ]; then exit 0; fi
  fi
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --keep | --remove)
        [ "$_drill_action" = drill ] || { snapshot_usage; exit 1; }
        _drill_action="${1#--}" ;;
      --only)
        [ "$#" -ge 2 ] && [ -z "$_drill_only" ] || { snapshot_usage; exit 1; }
        snapshot_known "$2" || exit 1
        _drill_only="$2"
        shift ;;
      -*) snapshot_usage; exit 1 ;;
      *)
        [ -z "$_drill_id" ] || { snapshot_usage; exit 1; }
        snapshot_id "$1" || exit 1
        _drill_id="$1" ;;
    esac
    shift
  done
  if [ "$_drill_action" = remove ] && [ -n "$_drill_id$_drill_only" ]; then snapshot_usage; exit 1; fi
  if [ "$_drill_kind" = manual ]; then
    if [ ! -f .drill-snapshot ]; then
      echo 'A drill needs its one-time approval here (.drill-snapshot), which opscrew restore --drill writes once you approve it, so nothing was changed. Run opscrew restore --drill.' >&2
      exit 1
    fi
    approved=""; choice=""; expiry=""; kept=""
    read -r approved choice expiry kept < .drill-snapshot || true
    rm -f .drill-snapshot
    if [ "$approved" != "${_drill_id:--}" ] || [ "$choice" != "$_drill_action" ] || [ "$kept" != "${_drill_only:--}" ]; then
      echo 'The one-time approval here (.drill-snapshot) is for another drill, so OpsCrew removed it and changed nothing. Run opscrew restore --drill again.' >&2
      exit 1
    fi
    case "$expiry" in "" | *[!0-9]* | ???????????*) expiry=0 ;; esac
    if [ "$expiry" -le "$(date +%s)" ]; then
      echo 'The one-time approval of this drill expired before it started, so nothing was changed. Run opscrew restore --drill again.' >&2
      exit 1
    fi
  fi
  exec 7> .start.lock
  if ! flock -n 7; then drill_skip locked; fi
  if snapshot_rotation_held 'OpsCrew skipped this drill: '; then drill_skip rotation; fi
  if [ "$_drill_action" = remove ]; then
    if ! drill_left; then
      echo 'There is no drill'\''s copy here, so nothing was changed.' >&2
      echo "drill-removal none"
      exit 0
    fi
    if drill_remove_all; then echo "drill-removal removed"; exit 0; fi
    echo 'OpsCrew could not remove every part of the drill'\''s copy (the project shop-drill, its volumes and folders). Run opscrew restore --drill --remove again.' >&2
    echo "drill-removal failed"
    exit 2
  fi
  for _drill_k in .drill/*/kept; do
    if [ -f "$_drill_k" ]; then
      if [ "$_drill_kind" = scheduled ]; then drill_skip kept; fi
      _drill_k="${_drill_k%/kept}"
      printf 'A kept copy of the snapshot %s is still here, so OpsCrew started no other drill: nothing was changed. Remove it with opscrew restore --drill --remove, then run the drill again.\n' "${_drill_k#.drill/}" >&2
      echo "drill-kept ${_drill_k#.drill/}"
      exit 1
    fi
  done
  if drill_left; then
    if ! drill_remove_all; then drill_record failed leftovers; exit 2; fi
    _drill_cleaned=yes
  fi
  if [ -z "$_drill_id" ]; then
    _drill_id="$(for _drill_f in .snapshots/*/about.json; do case "$_drill_f" in *.partial/* | *.taking/*) continue ;; esac; if [ "$_drill_kind" = scheduled ] && ! grep -qF '"kind":"scheduled"' "$_drill_f" 2> /dev/null; then continue; fi; _drill_f="${_drill_f%/about.json}"; if [ -f "$_drill_f"/taken ]; then echo "$(cat "$_drill_f"/taken) ${_drill_f#.snapshots/}"; fi; done | sort -r | head -n 1 | cut -d ' ' -f 2)"
  fi
  if [ "$_drill_kind" = scheduled ] && { [ -z "$_drill_id" ] || ! snapshot_complete "$_drill_id"; }; then drill_skip none; fi
  if [ -z "$_drill_id" ] || ! snapshot_complete "$_drill_id"; then
    printf 'There is no complete snapshot %s here to drill, so nothing was changed. opscrew snapshot list shows the snapshots.\n' "$_drill_id" >&2
    exit 1
  fi
  _drill_list="$(snapshot_parts "$_drill_id")"
  _drill_list="$(echo $_drill_list)"
  if [ -n "$_drill_only" ]; then
    case " $_drill_list " in
      *" $_drill_only "*) _drill_list="$_drill_only" ;;
      *) printf 'The snapshot %s holds no copy of %s, so nothing was changed.\n' "$_drill_id" "$_drill_only" >&2; exit 1 ;;
    esac
  fi
  if [ -z "$_drill_list" ]; then
    printf 'The snapshot %s holds no copy of any part, so nothing was changed.\n' "$_drill_id" >&2
    exit 1
  fi
  _drill_version="$(sed -n 's/.*"version":"sha256:\([0-9a-f]\{12\}\).*/\1/p' .snapshots/"$_drill_id"/about.json)"
  _drill_size="$(du -sk .snapshots/"$_drill_id" | cut -f 1)"
  if ! df -Pk . | awk -v s="$_drill_size" 'NR == 2 { m = $2 / 10; if (m < 1048576) m = 1048576; exit !($4 >= s + m) }'; then drill_skip disk; fi
  _drill_need=512
  for _drill_p in $_drill_list; do _drill_need=$((_drill_need + $(drill_memory "$_drill_p"))); done
  _drill_free=""
  if [ -r /proc/meminfo ]; then _drill_free="$(awk '/^MemAvailable:/ { a = $2 } /^MemFree:/ { f = $2 } END { if (a == "") a = f; if (a != "") print int(a / 1024) }' /proc/meminfo)"; fi
  if [ -n "$_drill_free" ] && [ "$_drill_free" -lt "$_drill_need" ]; then drill_skip memory; fi
  _drill_dir=.drill/"$_drill_id"
  trap 'drill_finish failed stopped' HUP INT TERM
  mkdir -p "$_drill_dir" || drill_finish failed files
  _drill_image=""
  if [ "$_drill_kind" = scheduled ]; then
    _drill_hex="$(sed -n 's/.*"version":"sha256:\([0-9a-f]\{64\}\)".*/\1/p' .snapshots/"$_drill_id"/about.json)"
    [ -n "$_drill_hex" ] || drill_finish failed version
    cp -Rp .drill-recipe/. "$_drill_dir"/ || drill_finish failed files
    rm -f "$_drill_dir"/schedule
    chmod 700 "$_drill_dir" || drill_finish failed files
    for _drill_f in "$_drill_dir"/*.env; do if [ -f "$_drill_f" ]; then chmod 600 "$_drill_f" || drill_finish failed files; fi; done
    [ -f "$_drill_dir"/compose.yaml ] || drill_finish failed files
    _drill_image="$(sed -n 's|^ *image: *\(ghcr\.io/[a-z0-9._/-]*\)@sha256:0\{64\}$|\1|p' "$_drill_dir"/compose.yaml | head -n 1)"
    [ -n "$_drill_image" ] || drill_finish failed files
    _drill_image="$_drill_image@sha256:$_drill_hex"
    { sed "s|@sha256:0\{64\}\$|@sha256:$_drill_hex|" "$_drill_dir"/compose.yaml > "$_drill_dir"/compose.yaml.new && mv -f "$_drill_dir"/compose.yaml.new "$_drill_dir"/compose.yaml; } || drill_finish failed files
  else
    while IFS=' ' read -r _drill_what _drill_a _drill_b; do
      case "$_drill_what" in
        image) _drill_image="$_drill_a" ;;
        file)
          case "$_drill_a" in "" | /* | *..* | *[!A-Za-z0-9._/-]*) drill_finish failed files ;; esac
          case "$_drill_a" in */*) mkdir -p "$_drill_dir"/"${_drill_a%/*}" || drill_finish failed files ;; esac
          _drill_mode=022; case "$_drill_a" in *.env) _drill_mode=077 ;; esac
          (umask "$_drill_mode" && printf '%s' "$_drill_b" | base64 -d > "$_drill_dir"/"$_drill_a") || drill_finish failed files ;;
        "") ;;
        *) drill_finish failed files ;;
      esac
    done
  fi
  [ -f "$_drill_dir"/compose.yaml ] || drill_finish failed files
  case "$_drill_image" in
    ghcr.io/*@sha256:*) ;;
    *) drill_finish failed files ;;
  esac
  case "${_drill_image#ghcr.io/}" in *[!a-z0-9._/@:-]*) drill_finish failed files ;; esac
  (
    : > .drill/.secrets.env
    : > .drill/.fill.sed
    for placeholder in $(grep -rhoE '@SECRET:[A-Za-z][A-Za-z0-9_-]*:(hex32|hex64|b64k32|gk)@' "$_drill_dir" | sort -u); do
      rest="${placeholder#@SECRET:}"
      name="${rest%%:*}"
      format="${rest#*:}"
      value="$(sed -n "s/^$name=//p" .drill/.secrets.env | head -n 1)"
      if [ -z "$value" ]; then
        value="$(generate "${format%@}")"
        printf '%s=%s\n' "$name" "$value" >> .drill/.secrets.env
      fi
      printf 's|%s|%s|g\n' "$placeholder" "$value" >> .drill/.fill.sed
    done
  ) || drill_finish failed files
  for _drill_f in $(grep -rlE '@SECRET:[A-Za-z][A-Za-z0-9_-]*:(hex32|hex64|b64k32|gk)@' "$_drill_dir" || true); do
    { sed -f .drill/.fill.sed "$_drill_f" > "$_drill_f.new" && mv -f "$_drill_f.new" "$_drill_f"; } || drill_finish failed files
  done
  rm -f .drill/.secrets.env .drill/.fill.sed
  (
    _drill_sleep=""
    trap 'kill "$_drill_sleep" 2> /dev/null; exit 0' TERM
    sleep 1800 &
    _drill_sleep=$!
    wait "$_drill_sleep" || exit 0
    : > .drill/.timed-out
    drill_kill
  ) < /dev/null > /dev/null 2>&1 &
  _drill_watch=$!
  if ! docker image inspect "$_drill_image" > /dev/null 2>&1; then
    case "$_drill_image" in
      *@sha256:*) docker pull "$_drill_image" >> "$_drill_dir"/restore.log 2>&1 || drill_finish failed gone ;;
      *) drill_finish failed gone ;;
    esac
  fi
  docker compose -p shop-drill -f "$_drill_dir"/compose.yaml create >> "$_drill_dir"/restore.log 2>&1 || drill_finish failed start
  drill_cut_off || drill_finish failed network
  _drill_up=""
  for _drill_p in $_drill_list; do
    case " db " in *" $_drill_p "*) _drill_up="$_drill_up $_drill_p" ;; esac
  done
  if [ -n "$_drill_up" ]; then docker compose -p shop-drill -f "$_drill_dir"/compose.yaml up -d --no-deps --wait $_drill_up >> "$_drill_dir"/restore.log 2>&1 || drill_finish failed start; fi
  drill_cut_off || drill_finish failed network
  SNAPSHOT_NO_WAIT=''
  for _drill_p in $_drill_list; do
    _drill_t="$(date +%s)"
    if ! snapshot_restore "$_drill_id" "$_drill_p"; then drill_finish not-restored "$_drill_p"; fi
    _drill_bytes="$(wc -c < .snapshots/"$_drill_id"/"$(part_file "$_drill_p")" | tr -d ' ')"
    _drill_parts="${_drill_parts:+$_drill_parts,}$_drill_p:$_drill_bytes:$(( $(date +%s) - _drill_t ))"
  done
  _drill_t="$(date +%s)"
  _drill_state=stopped
  if docker compose -p shop-drill -f "$_drill_dir"/compose.yaml up -d --no-deps app >> "$_drill_dir"/restore.log 2>&1; then
    drill_cut_off || drill_finish failed network
    _drill_c="$(docker compose -p shop-drill -f "$_drill_dir"/compose.yaml ps -aq app 2>> "$_drill_dir"/restore.log)" || _drill_c=""
    if [ "$(docker inspect --format '{{if .State.Health}}yes{{end}}' "$_drill_c" 2> /dev/null || true)" = yes ]; then
      while :; do
        _drill_state="$(docker inspect --format '{{.State.Health.Status}}' "$_drill_c" 2> /dev/null || echo stopped)"
        if [ "$_drill_state" = healthy ]; then break; fi
        if [ $(( $(date +%s) - _drill_t )) -ge 300 ] || drill_timed_out; then break; fi
        sleep 5
      done
    else
      sleep 60
      _drill_state="$(docker inspect --format '{{.State.Status}}' "$_drill_c" 2> /dev/null || echo stopped)"
      if [ "$_drill_state" != running ]; then _drill_state=stopped; fi
    fi
  fi
  _drill_health="$_drill_state:$(( $(date +%s) - _drill_t ))"
  _drill_bad=""
  for _drill_p in $_drill_list; do
    case " db " in *" $_drill_p "*) ;; *) continue ;; esac
    _drill_n="$(drill_count "$_drill_p" | tr -d ' \r' | tail -n 1)"
    case "$_drill_n" in "" | *[!0-9]*) _drill_n=failed ;; esac
    _drill_tables="${_drill_tables:+$_drill_tables,}$_drill_p:$_drill_n"
    case "$_drill_n" in failed | 0) _drill_bad="${_drill_bad:-$_drill_p}" ;; esac
  done
  if [ -n "$_drill_bad" ]; then drill_finish not-restored "$_drill_bad"; fi
  case "$_drill_state" in healthy | running) drill_finish healthy ;; esac
  drill_finish unhealthy
)
if [ "${OPSCREW_SNAPSHOT_FUNCTIONS:-}" = 1 ]; then return 0; fi
case "${1:-}" in
  list)
    for _each in .snapshots/*/about.json; do
      case "$_each" in *.partial/* | *.taking/*) continue ;; esac
      if [ -f "$_each" ]; then cat "$_each"; fi
    done ;;
  offsite)
    [ "$#" -eq 2 ] || { snapshot_usage; exit 1; }
    snapshot_id "$2" ;;
  drill)
    shift
    snapshot_cmd_drill "$@" ;;
  take | restore | delete | hold | resume)
    if [ "${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] || [ "${2:-deploy}" != rollback ]; then
      exec 7> .start.lock
      flock 7
    fi
    _command="$1"
    shift
    case "$_command" in
      take) snapshot_cmd_take "$@" ;;
      restore) snapshot_cmd_restore "$@" ;;
      hold) [ "$#" -eq 0 ] || { snapshot_usage; exit 1; }; snapshot_cmd_hold ;;
      resume) [ "$#" -eq 0 ] || { snapshot_usage; exit 1; }; snapshot_cmd_resume ;;
      delete)
        [ "$#" -eq 1 ] || { snapshot_usage; exit 1; }
        snapshot_id "$1"
        if [ ! -d .snapshots/"$1" ]; then
          printf 'There is no snapshot %s on the app'\''s server.\n' "$1" >&2
          exit 1
        fi
        rm -rf .snapshots/"$1" ;;
    esac ;;
  *)
    snapshot_usage
    exit 1 ;;
esac
SNAPSHOT
