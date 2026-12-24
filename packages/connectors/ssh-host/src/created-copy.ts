// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The one command `app` can run on a server the pool created (feature 100, T10020; ADR 0042,
 * amendment of 2026-12-23, points 10 and 11). The server's first-boot file installs it beside the
 * copy command, as the forced command of the app's copy key: there is no deploy key on the server.
 *
 * `app` asks what the server runs (`about`), sends it the release's image (`load`) and its files
 * with the settings (`put`), and has it switch to them (`use`). Images, files and settings come on
 * stdin only. What stays the same as on a kept server is the copy command's own (`./copy-control`).
 */
import { sha256Hex } from "@opscrew/core";
import { z } from "zod";
import {
  COPY_CONTROL_IDLE_WORKERS_REL,
  COPY_CONTROL_SCRIPT,
  copyControlKeyComment,
  normalizeCopyControlPublicKey,
  TAKE_LOCK,
} from "./copy-control";
import { AppNameSchema } from "./types";

export const CREATED_COPY_VERSION = 1;

/** Root's, mode 0755, on every created server. */
export const CREATED_COPY_SCRIPT = "/usr/local/sbin/opscrew-created-copy";

/**
 * A folder of the deploy user that every start of the server makes again, empty: what the copy was
 * last healthy on (`stamp`), and `on`, without which its container can't start (`CREATED_GATE` in
 * iac-templates).
 */
export const CREATED_RUN_DIR = "/run/opscrew-created";

/** Which first-boot file made the server, as one SHA-256. */
export const CREATED_BOOT_FILE = "/etc/opscrew/created.boot";

/** Every server's first boot ends with the first, after a restart that the second announces. */
const FIRST_BOOT_DONE = "/var/lib/opscrew-ready";
const FIRST_BOOT_RESTART = "/run/opscrew-reboot-pending";

/** The files a created copy has in the app's folder, as `put` names them. */
export const CREATED_COPY_FILES = ["compose.yaml", "start.sh", "app.env", "worker.db.env"] as const;

/** `use` ends with this code when the copy didn't get healthy on what it was told to run. */
export const CREATED_COPY_FAILED_EXIT = 4;

/**
 * What `app` fills in for each server in the first-boot file, which is a template (`./created-boot`):
 * only `app` has the servers' keys for the private network.
 */
export const CREATED_BOOT_FIELDS = {
  address: "@@OPSCREW_SLOT_ADDRESS@@",
  service: "@@OPSCREW_SLOT_SERVICE@@",
  privateKey: "@@OPSCREW_SLOT_KEY@@",
  boot: "@@OPSCREW_SLOT_BOOT@@",
} as const;

/** What a created server runs: `app` for a web copy, or a worker's name. */
const ServiceSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/)
  .or(z.literal(CREATED_BOOT_FIELDS.service));

/** The only line in the deploy user's `authorized_keys` on a created server. */
export function createdCopyKeyLine(publicKey: string, app: string, service: string): string {
  const bare = normalizeCopyControlPublicKey(publicKey);
  return `restrict,command="${CREATED_COPY_SCRIPT} ${AppNameSchema.parse(app)} ${ServiceSchema.parse(service)}" ${bare} ${copyControlKeyComment(app)}`;
}

/**
 * The image's name on a created server and, for the moment it is sent, on `app`: one that no
 * registry can answer for, so a missing image is never looked for elsewhere.
 */
export function createdImageName(app: string, slot: string, digest: string): string {
  return `localhost/opscrew/${app}-${slot}:${digest}`;
}

/** The script at {@link CREATED_COPY_SCRIPT}: `sh` for dash and BusyBox, without `eval`. */
export function renderCreatedCopyScript(): string {
  return `#!/bin/sh
# opscrew-created-copy version ${CREATED_COPY_VERSION}
# Managed by OpsCrew (ADR 0042): the only command the app's server can run on this one, which its
# pool created. Bound in authorized_keys: restrict,command="${CREATED_COPY_SCRIPT} <app> <service>".
# Accepts only:
#   about [<image>]            created 1 <first-boot file> <what it runs, or -> <running|ending|stopped> <image here: yes|no|->
#   load                       an image, on stdin
#   put <stamp>                the copy's files, on stdin: "<name> <base64>" lines, then "end"
#   use <stamp> <image> keep   switches a copy that runs to them; start: starts it on them
# and, as on every copy server: status, stats and stop, or worker-status and worker-stop.
set -euf
umask 077
LC_ALL=C
export LC_ALL
trap "" PIPE

refuse() {
  printf 'opscrew-created-copy: refused %s\\n' "$1" >&2
  exit "\${2:-2}"
}
name() { case "$1" in "" | -* | *[!a-z0-9-]*) return 1 ;; esac; }
hex64() {
  case "$1" in "" | *[!0-9a-f]*) return 1 ;; esac
  [ "\${#1}" -eq 64 ]
}

[ "$#" -eq 2 ] || refuse args
APP=$1
SERVICE=$2
name "$APP" || refuse app
name "$SERVICE" || refuse service
APP_DIR="/srv/apps/$APP"
if [ -L /srv/apps ] || [ -L "$APP_DIR" ] || [ ! -d "$APP_DIR" ]; then refuse app-dir; fi
# Until its first boot is over nothing starts here: it can end with a restart.
if [ ! -f ${FIRST_BOOT_DONE} ] || [ -f ${FIRST_BOOT_RESTART} ]; then refuse first-boot 3; fi
RUN_DIR="${CREATED_RUN_DIR}"
NEXT="$APP_DIR/.next"
IDLE="$APP_DIR/${COPY_CONTROL_IDLE_WORKERS_REL}/$SERVICE"

request="\${SSH_ORIGINAL_COMMAND:-}"
case "$request" in
  "" | " "* | *" " | *"  "* | *..* | *[!a-z0-9._/:' '-]*) refuse request ;;
esac
IFS=' '
set -- $request

image_name() { # localhost/opscrew/<app>-<server>:<digest>
  case "$1" in "localhost/opscrew/$APP-"*:*) ;; *) return 1 ;; esac
  _in_name=\${1#localhost/opscrew/}
  name "\${_in_name%%:*}" && hex64 "\${_in_name#*:}"
}
ids() { # -q or -aq; a one-off container, such as a backlog reading, is no copy
  docker ps "$1" --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=$SERVICE" --filter label=com.docker.compose.oneoff=False 2>/dev/null
}
state() { # a worker that was told to stop finishes its job first, and takes no other
  _st_up=$(ids -q) || refuse docker 3
  if [ -z "$_st_up" ]; then echo stopped; elif [ -f "$IDLE" ]; then echo ending; else echo running; fi
}
line_in() { # file; its first line when that is a SHA-256, else -
  _li=$(head -n 1 "$1" 2>/dev/null) || _li=""
  if hex64 "$_li"; then printf '%s' "$_li"; else printf '%s' -; fi
}
said() { printf '{"app":"%s","service":"%s","action":"%s"}\\n' "$APP" "$SERVICE" "$1"; }

${TAKE_LOCK}
case "$1 $#" in
  "about 1" | "about 2")
    here=-
    if [ "$#" -eq 2 ]; then
      image_name "$2" || refuse image
      if docker image inspect "$2" >/dev/null 2>&1; then here=yes; else here=no; fi
    fi
    now=$(state)
    printf 'created 1 %s %s %s %s\\n' "$(line_in "${CREATED_BOOT_FILE}")" "$(line_in "$RUN_DIR/stamp")" "$now" "$here"
    ;;

  "load 1")
    docker load >/dev/null 2>&1 || refuse load 3
    said load
    ;;

  "put 2")
    hex64 "$2" || refuse stamp
    if [ -L "$NEXT" ]; then refuse symlink; fi
    coming=$(mktemp -d "$APP_DIR/.coming.XXXXXX") || refuse disk 3
    trap 'rm -rf "\${coming:?}"' EXIT
    whole=no
    while IFS=' ' read -r file text; do
      case "$file" in
        end) whole=yes; break ;;
        ${CREATED_COPY_FILES.join(" | ")}) printf '%s' "$text" | base64 -d > "$coming/$file" || refuse disk 3 ;;
        *) refuse file ;;
      esac
    done
    # What was cut off is never used.
    if [ "$whole" != yes ] || [ ! -s "$coming/compose.yaml" ] || [ ! -s "$coming/start.sh" ]; then refuse files; fi
    printf '%s\\n' "$2" > "$coming/stamp" || refuse disk 3
    rm -rf "\${APP_DIR:?}/.next"
    mv "$coming" "$NEXT"
    trap - EXIT
    said put
    ;;

  "use 4")
    hex64 "$2" || refuse stamp
    image_name "$3" || refuse image
    case "$4" in keep | start) ;; *) refuse args ;; esac
    take_lock "\\"service\\":\\"$SERVICE\\","
    if [ -L "$NEXT" ]; then refuse symlink; fi
    if [ "$(line_in "$NEXT/stamp")" != "$2" ]; then refuse files-missing 3; fi
    docker image inspect "$3" >/dev/null 2>&1 || refuse image-missing 3
    # It was stopped since it was asked: a start is the controller's to decide.
    if [ "$4" = keep ] && [ "$(state)" != running ]; then
      said none
      exit 0
    fi
    # From here on it is on nothing for sure, until it is healthy.
    rm -f "\${RUN_DIR:?}/stamp"
    for file in ${CREATED_COPY_FILES.join(" ")}; do
      if [ -f "$NEXT/$file" ]; then
        cat "$NEXT/$file" > "$APP_DIR/.$file.new"
        mv -f "$APP_DIR/.$file.new" "$APP_DIR/$file"
      else
        rm -f "\${APP_DIR:?}/\${file:?}"
      fi
    done
    mkdir -p "$RUN_DIR/on"
    rm -f "\${IDLE:?}"
    log="$APP_DIR/.start.log"
    if (cd "$APP_DIR" && exec sh ./start.sh "$3") < /dev/null > "$log" 2>&1 9>&-; then
      printf '%s\\n' "$2" > "$RUN_DIR/stamp.new"
      mv -f "$RUN_DIR/stamp.new" "$RUN_DIR/stamp"
      rm -rf "\${APP_DIR:?}/.next"
      # The releases before it, which would fill the disk.
      for old in $(docker images --format '{{.Repository}}:{{.Tag}}' "\${3%%:*}" 2>/dev/null | tr '\\n' ' '); do
        if [ "$old" != "$3" ]; then docker rmi "$old" >/dev/null 2>&1 || true; fi
      done
      said use
    else
      # Only the start script's own words: an error of Docker's can quote a line of the settings.
      why=$(sed -n 's/^why: //p' "$log" | tail -n 1)
      printf '%s\\n' "\${why:-Docker didn't start it.}"
      exit ${CREATED_COPY_FAILED_EXIT}
    fi
    ;;

  "status 1" | "stats 1" | "stop 1" | "worker-status 2" | "worker-stop 2")
    case "$1:$SERVICE" in
      worker-*:app) refuse command ;;
      worker-*) [ "$2" = "$SERVICE" ] || refuse worker ;;
      *:app) ;;
      *) refuse command ;;
    esac
    if [ -f "$APP_DIR/compose.yaml" ]; then
      if [ "$SERVICE" = app ]; then exec ${COPY_CONTROL_SCRIPT} "$APP"; fi
      exec ${COPY_CONTROL_SCRIPT} "$APP" --workers "$SERVICE"
    fi
    # Nothing was ever sent here: the same answers, about nothing.
    case "$1" in
      status) printf '{"app":"%s","running":false,"status":"missing","restarts":0}\\n' "$APP" ;;
      stats) printf '{"app":"%s","running":false,"cpuPercent":null,"memoryPercent":null}\\n' "$APP" ;;
      stop) printf '{"app":"%s","action":"stop"}\\n' "$APP" ;;
      worker-status) printf '{"app":"%s","worker":"%s","containers":0,"running":0,"exitCode":null}\\n' "$APP" "$SERVICE" ;;
      worker-stop) printf '{"app":"%s","worker":"%s","action":"stop"}\\n' "$APP" "$SERVICE" ;;
    esac
    ;;

  *) refuse command ;;
esac
`;
}

export function createdCopyScriptSha256(): string {
  return sha256Hex(renderCreatedCopyScript());
}
