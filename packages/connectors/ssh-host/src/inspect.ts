// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell and Go templates, not JavaScript templates.
import { IPV6_APPROVED_FILE, type RemoteExec } from "@opscrew/contracts";
import { canonicalJson, isRecord, OpsCrewError } from "@opscrew/core";
import { AUTOSCALE_INSPECT_SNIPPET, parseAutoscaleFacts } from "./autoscale";
import {
  ADDON_KINDS,
  ADDON_PROJECTS,
  ALLOY_APPS_DIR,
  ALLOY_CONF_DIR,
  ALLOY_DESTINATIONS_FILE,
  ALLOY_NEEDS_FILE,
  ALLOY_POSTGRES_HOST_FILE,
  ALLOY_SECRET_FILES,
  ALLOY_SERVER_CONFIG,
  ALLOY_SHARED_VERSION_FILE,
  APP_RECORDS_DIR,
  APPS_DIR,
  addonDir,
  CHECK_KEY_COMMENT,
  CHECK_KEY_LINE_RE,
  DATA_DIR,
  DOCKER_DAEMON_JSON,
  DOCKER_DAEMON_JSON_PATH,
  DRILL_DIR,
  DRILL_FIND,
  DRILL_RECIPE,
  DRILL_VALUES,
  drillScheduleTag,
  EDGE_DIR,
  FAIL2BAN_JAIL_PATH,
  GAME_DATA_ENTRIES,
  GRAFANA_ADMIN_CREDENTIAL,
  HASHED_RUNTIME_FILES,
  HOST_SYSCTL_KEYS,
  OLD_CHECK_KEY_LINE_RE,
  PORTAINER_DIR,
  PORTAINER_PROJECT,
  PREVIEW_COMMAND_FILE,
  PREVIEW_KEY_LINE_RE,
  READY_FLAG,
  RECIPE_LEFT_OUT_FIND,
  RECORD_PATH,
  RUNNERS_DIR,
  RUNTIME_FILE_NAMES,
  SECRET_RUNTIME_FILES,
  SHARED_DIRS,
  SSHD_DROP_IN,
  STANDBY_CHECK_KEY_LINE_RE,
  SYSCTL_FILE,
  snapshotScheduleTag,
  TUNNELS_DIR,
  tunnelProject,
  UNLOCK_KEY_LINE_RE,
} from "./constants";
import { COPY_CONTROL_KEY_LINE_RE, COPY_CONTROL_SCRIPT } from "./copy-control";
import { CRASH_LOOP_INSPECT_SNIPPET, parseCrashLoopFacts } from "./crash-loop";
import {
  type CryptFacts,
  cryptInspectScript,
  parseCryptFacts,
  parseSwapFacts,
  type SwapDeviceFact,
  swapInspectScript,
} from "./crypt";
import { DATA_VOLUME_MARKER_FILE, type DataVolumeFacts } from "./data-volume";
import {
  DNS_UPDATER_CONFIG_DIR,
  DNS_UPDATER_SCRIPT,
  DNS_UPDATER_SERVICE_UNIT,
  DNS_UPDATER_STATE_DIR,
  DNS_UPDATER_TIMER_UNIT,
} from "./dns-updater";
import {
  type HostFacts,
  HostFactsSchema,
  HostRecordSchema,
  type RunnerFact,
  type RunnerFacts,
  RunnerFactsSchema,
  type UptimeReportFacts,
  type WebFilterFacts,
} from "./facts";
import { foreignFirewalls } from "./firewall";
import { GAME_AGENT_HOST_DIR } from "./game-agent";
import { type GrantParams, GrantParamsSchema } from "./grant";
import {
  LINUXGSM_ETC_DIR,
  LINUXGSM_LIBEXEC_DIR,
  LINUXGSM_ROOT_DIR,
  LINUXGSM_SUDOERS_DIR,
  LINUXGSM_SYSTEMD_DIR,
  LINUXGSM_UNIT_HEADER,
} from "./linuxgsm";
import { STEAM_LOGIN_BEGIN } from "./linuxgsm-steam";
import { NETWORK_DROP_IN, WIREGUARD_DIR } from "./network";
import {
  NETWORK_FILTER_SCRIPT_PREFIX,
  NETWORK_FILTER_UNIT,
  networkFilterChain,
  networkFilterDropInPath,
  networkFilterService,
} from "./network-filter";
import {
  DNS_UPDATER_READ_BYTES,
  dockerdFlags,
  EXIT_MARK,
  engineVersion,
  linesOf,
  parseAddons,
  parseAddresses,
  parseAppNames,
  parseAppRecords,
  parseAptPeriodic,
  parseAvx,
  parseBoard,
  parseContainers,
  parseDataVolume,
  parseDf,
  parseDirs,
  parseDnsUpdaterFiles,
  parseDnsUpdaters,
  parseDockerUserChain,
  parseDpkg,
  parseDrills,
  parseFree,
  parseGameData,
  parseIpv4Routes,
  parseKernel,
  parseLinuxGsmInstalls,
  parseLinuxGsmUsers,
  parseMonitoring,
  parseNetworkState,
  parseNsswitchPasswd,
  parseOpensshVersion,
  parseOsRelease,
  parsePairs,
  parsePower,
  parsePreviews,
  parseRunners,
  parseRuntimeFiles,
  parseSs,
  parseSshdT,
  parseStorage,
  parseStorageServer,
  parseSysctl,
  parseUfwAdded,
  parseUfwDefaults,
  parseUfwIpv6,
  parseUsers,
  parseWebFilterChain,
  parseWireguardLinks,
  SECTION_MARK,
  type Section,
  splitSections,
  udpPorts,
} from "./parse";
import {
  callOptions,
  privilegeProbeScript,
  probePrivilege,
  type RemoteCall,
  ROOT_IMAGE_TIMEOUT_MS,
  readAsRoot,
  readFailure,
  rootCall,
} from "./privilege";

export { privilegeProbeScript, probePrivilege };

import { PLATFORM_RUNNERS_LOOP, parsePlatformRunners } from "./platform-runner";
import { RESTORE_GUARD_FUNCTION } from "./restore-guard";
import { parseRunnerKeys, RUNNER_KEYS_SNIPPET } from "./runner-keys";
import { parseRunnerSops, RUNNER_SOPS_SNIPPET } from "./runner-sops";
import { asDeployUser, asLogin, asRoot, buildScript } from "./shell";
import {
  SSH_FIREWALL_FUNCTIONS,
  SSH_FIREWALL_RULES,
  SSH_FIREWALL_SERVICE,
  SSH_FIREWALL_UNIT,
} from "./ssh-firewall";
import { stepScripts } from "./steps";
import {
  STORAGE_EDGE_DIR,
  STORAGE_GROUP,
  STORAGE_OWNER_FILE,
  STORAGE_SFTP_USER,
  type StorageFacts,
} from "./storage";
import { parseTailscaleInspect, TAILSCALE_INSPECT_SNIPPET } from "./tailscale";
import { parseTuning, TUNING_SNIPPET } from "./tuning";
import { AppNameSchema, HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";
import { parseUptimeReport, UPTIME_REPORT_SNIPPET } from "./uptime-report";
import {
  WEB_FILTER_DROP_IN,
  WEB_FILTER_NFT_DROP_IN,
  WEB_FILTER_SCRIPT,
  WEB_FILTER_SERVICE,
  WEB_FILTER_TABLE6_HASH,
  WEB_FILTER_UNIT,
} from "./web-filter";

/** Packages whose state inspection reads (Docker's, the conflicting ones and OpsCrew's tools). */
export const INSPECTED_PACKAGES = [
  "docker-ce",
  "docker-ce-cli",
  "containerd.io",
  "docker-compose-plugin",
  "docker-buildx-plugin",
  "docker.io",
  "docker-compose",
  "docker-compose-v2",
  "docker-doc",
  "podman-docker",
  "containerd",
  "runc",
  "ufw",
  "unattended-upgrades",
  "curl",
  "fail2ban",
  "jq",
] as const;

/** Distribution packages Docker lists as conflicting with Docker Engine. */
export const CONFLICTING_PACKAGES = [
  "docker.io",
  "docker-compose",
  "docker-compose-v2",
  "docker-doc",
  "podman-docker",
  "containerd",
  "runc",
] as const;

const USERS_SNIPPET = `akf=$(sshd -T 2>/dev/null | awk '$1 == "authorizedkeysfile" { $1 = ""; sub(/^ /, ""); print }')
[ -n "$akf" ] || akf='.ssh/authorized_keys .ssh/authorized_keys2'
pwusers=$(getent shadow 2>/dev/null | awk -F: '$2 != "" && $2 !~ /^[!*]/ { print $1 }')
getent passwd | while IFS=: read -r name _x uid _g _c home shell; do
  case "$shell" in ''|*/nologin|*/false|*/sync|*/halt|*/shutdown) continue ;; esac
  case "$uid" in ''|*[!0-9]*) continue ;; esac
  if [ "$uid" -ne 0 ] && { [ "$uid" -lt 1000 ] || [ "$uid" -eq 65534 ]; }; then continue; fi
  pw=nopw
  if printf '%s\\n' "$pwusers" | grep -qxF -- "$name"; then pw=pw; fi
  keys=nokeys
  set -f
  for pat in $akf; do
    f=$(printf '%s' "$pat" | sed -e "s|%h|$home|g" -e "s|%u|$name|g" -e "s|%U|$uid|g" -e 's|%%|%|g')
    case "$f" in /*) ;; *) f="$home/$f" ;; esac
    if [ -s "$f" ]; then keys=keys; fi
  done
  set +f
  printf '%s:%s:%s:%s\\n' "$name" "$uid" "$pw" "$keys"
done`;

/** `app_name <name>`: the name is an OpsCrew app name (anything else is never printed). */
const APP_NAME_FN = `app_name() {
  case "$1" in ''|-*|*[!a-z0-9-]*) return 1 ;; esac
  [ "\${#1}" -le 41 ]
}`;

// LinuxGSM starts games via tmux in a oneshot service. MainPID can be zero, so inspect
// the kernel's membership of the exact active unit instead. Missing evidence grants nothing.
// A unit with a drop-in could run something else: only a restore's own is accepted.
const LINUXGSM_PIDS_SNIPPET = `${APP_NAME_FN}
${RESTORE_GUARD_FUNCTION}
for file in ${LINUXGSM_SYSTEMD_DIR}/opscrew-gamesrv-*.service; do
  [ -f "$file" ] && [ ! -L "$file" ] || continue
  unit=\${file##*/}
  app=\${unit#opscrew-gamesrv-}
  app=\${app%.service}
  app_name "$app" || continue
  [ "$(stat -c '%u:%g:%a' "$file")" = 0:0:644 ] || continue
  [ "$(head -n 1 "$file")" = '${LINUXGSM_UNIT_HEADER}' ] || continue
  group="/system.slice/$unit"
  props=$(systemctl show --all -p Id -p ActiveState -p FragmentPath -p ControlGroup -p User -p DropInPaths -p NeedDaemonReload "$unit") || continue
  guard=$(restore_guard "$file" "$app")
  user=$(printf '%s\\n' "$props" | awk -v unit="$unit" -v file="$file" -v group="$group" -v guard="$guard" '
    $0 == "Id=" unit { id=1 }
    $0 == "ActiveState=active" { active=1 }
    $0 == "FragmentPath=" file { fragment=1 }
    $0 == "ControlGroup=" group { cgroup=1 }
    $0 == "DropInPaths=" || (guard != "" && $0 == "DropInPaths=" guard) { plain=1 }
    $0 == "NeedDaemonReload=no" { loaded=1 }
    /^User=gamesrv-[a-z0-9-]+$/ { user=substr($0, 6) }
    END { if (id && active && fragment && cgroup && plain && loaded) print user }')
  [ -n "$user" ] || continue
  awk -v app="$app" -v user="$user" '/^[1-9][0-9]*$/ { print app, user, $0 }' "/sys/fs/cgroup$group/cgroup.procs"
done`;

/**
 * The shared folders and the runners' parent, then each app's folder in /srv/apps and /srv/data
 * (never through a link).
 */
const DIRS_SNIPPET = `${APP_NAME_FN}
dir_line() {
  if [ -L "$1" ]; then echo "$1 link"
  elif [ -d "$1" ]; then echo "$1 dir $(stat -c '%U %G %a' "$1") $(ls -A "$1" | wc -l)"
  elif [ -e "$1" ]; then echo "$1 other"
  else echo "$1 absent"; fi
}
for d in ${SHARED_DIRS.join(" ")} ${RUNNERS_DIR}; do dir_line "$d"; done
for parent in ${APPS_DIR} ${DATA_DIR}; do
  if [ -L "$parent" ] || [ ! -d "$parent" ]; then continue; fi
  for d in "$parent"/*; do
    app_name "\${d##*/}" || continue
    if [ -e "$d" ] || [ -L "$d" ]; then dir_line "$d"; fi
  done
done`;

/**
 * OpsCrew's runtime files of each app with a folder (`/srv/apps/<app>`), the app's site on the
 * shared edge included (the site file of the edge's proxy: `/srv/edge/sites/<app>.conf` when the
 * edge's Compose file is stamped nginx, `<app>.vhconf` when it is stamped openlitespeed,
 * `<app>.caddy` otherwise), then each service's
 * `<service>.env` found in the app's folder: kind, owner, group and mode of each, and the SHA-256
 * of the rendered ones only. Never prints a file's content, never hashes a file that
 * holds secrets, and never follows a symbolic link (an app folder that is a link, or /srv/apps
 * itself, is skipped; a site under a linked edge folder is reported as a link).
 */
export const RUNTIME_FILES_SNIPPET = `${APP_NAME_FN}
site_ext=caddy
if [ ! -L "${EDGE_DIR}" ] && [ -f "${EDGE_DIR}/compose.yaml" ] && [ ! -L "${EDGE_DIR}/compose.yaml" ]; then
  if grep -q '^x-opscrew-edge-proxy: *nginx *$' "${EDGE_DIR}/compose.yaml"; then site_ext=conf; fi
  if grep -q '^x-opscrew-edge-proxy: *openlitespeed *$' "${EDGE_DIR}/compose.yaml"; then site_ext=vhconf; fi
fi
if [ -d "${APPS_DIR}" ] && [ ! -L "${APPS_DIR}" ]; then
  for d in "${APPS_DIR}"/*; do
    app=\${d##*/}
    app_name "$app" || continue
    if [ -L "$d" ] || [ ! -d "$d" ]; then continue; fi
    for f in ${RUNTIME_FILE_NAMES.join(" ")}; do
      p="$d/$f"
      if [ "$f" = site ]; then
        p="${EDGE_DIR}/sites/$app.$site_ext"
        if [ -L "${EDGE_DIR}" ] || [ -L "${EDGE_DIR}/sites" ]; then echo "$app $f link"; continue; fi
      fi
      if [ -L "$p" ]; then echo "$app $f link"
      elif [ -f "$p" ]; then
        sum=-
        case "$f" in ${HASHED_RUNTIME_FILES.join("|")}) sum=$(sha256sum "$p" | cut -d ' ' -f 1) ;; esac
        echo "$app $f file $(stat -c '%U %G %a' "$p") \${sum:--}"
      elif [ -e "$p" ]; then echo "$app $f other"
      else echo "$app $f absent"; fi
    done
    for p in "$d"/*.env; do
      f=\${p##*/}
      case "$f" in ${SECRET_RUNTIME_FILES.join("|")}) continue ;; esac
      case "\${f%.env}" in [a-z]*) ;; *) continue ;; esac
      case "\${f%.env}" in *[!a-z0-9-]*) continue ;; esac
      if [ -L "$p" ]; then echo "$app $f link"
      elif [ -f "$p" ]; then echo "$app $f file $(stat -c '%U %G %a' "$p") -"
      elif [ -e "$p" ]; then echo "$app $f other"; fi
    done
  done
fi`;

/**
 * The kernel settings a host plan may raise: `live <key> <value>` for each, and `file <key>
 * <value>` for each line of OpsCrew's file in /etc/sysctl.d.
 */
export const SYSCTL_SNIPPET = `for k in ${HOST_SYSCTL_KEYS.join(" ")}; do printf 'live %s %s\\n' "$k" "$(sysctl -n "$k" 2>/dev/null)"; done
if [ -f ${SYSCTL_FILE} ] && [ ! -L ${SYSCTL_FILE} ]; then sed -n 's/^\\([a-z0-9_.]*\\) = \\([0-9]*\\)$/file \\1 \\2/p' ${SYSCTL_FILE}; fi`;

/** Each app's record on one line, after its name (records hold no secrets). */
const APPS_SNIPPET = `${APP_NAME_FN}
for f in "${APP_RECORDS_DIR}"/*.json; do
  if [ -L "$f" ] || [ ! -f "$f" ]; then continue; fi
  name=\${f##*/}
  name=\${name%.json}
  app_name "$name" || continue
  printf '%s ' "$name"
  tr '\\r\\n' '  ' < "$f"
  echo
done`;

/** Portainer, and each app's tunnel connector (`tunnel:<app>`) in its folder of /srv/opscrew/cloudflared. */
const ADDONS_SNIPPET = `${APP_NAME_FN}
addon() {
  if [ -f "$2/compose.yaml" ]; then
    sum=$(sha256sum "$2/compose.yaml" | cut -d ' ' -f 1)
    secret=no
    if [ -s "$2/$3" ]; then secret=yes; fi
    id=$(head -n 1 "$2/tunnel.id" 2>/dev/null) || id=''
    echo "$1 installed \${sum:--} $secret \${id:--}"
  else
    echo "$1 absent"
  fi
}
if [ -d "${TUNNELS_DIR}" ] && [ ! -L "${TUNNELS_DIR}" ]; then
  for d in "${TUNNELS_DIR}"/*; do
    app_name "\${d##*/}" || continue
    if [ -L "$d" ] || [ ! -d "$d" ]; then continue; fi
    addon "tunnel:\${d##*/}" "$d" tunnel.env
  done
fi
addon portainer ${PORTAINER_DIR} admin_password
# The monitoring add-ons: "kept" is a folder without its Compose file (Beszel's history kept).
monitor() {
  if [ -L "$2" ] || [ ! -d "$2" ]; then echo "$1 absent"; return 0; fi
  state=kept
  sum=-
  if [ -f "$2/compose.yaml" ]; then
    state=installed
    sum=$(sha256sum "$2/compose.yaml" | cut -d ' ' -f 1)
  fi
  data=no
  if [ -d "$2/data" ]; then data=yes; fi
  echo "$1 $state \${sum:--} $data -"
}
${ADDON_KINDS.map((kind) => `monitor ${kind} ${addonDir(kind, "root")}`).join("\n")}`;

/**
 * The monitoring stack in its folder, on a server the user owns or one OpsCrew created: `stack`,
 * then the SHA-256 of each of its files (never its password file, and not OpsCrew's own
 * dot-files), and `credential` when its password file is there (never read). Then this server's
 * Alloy and where it sends (an Alloy without OpsCrew's destinations file is feature 017's, which
 * sends to Grafana Cloud only), the SHA-256 of each of its files but its secret ones, and the
 * Postgres host its step wrote apart from the data source. Never reads a secret file, and never
 * follows a link.
 */
export const MONITORING_SNIPPET = `for d in ${addonDir("monitoring", "root")} ${addonDir("monitoring", "login")}; do
  if [ -L "$d" ] || [ ! -f "$d/compose.yaml" ]; then continue; fi
  echo stack
  find "$d" -type f ! -name ${GRAFANA_ADMIN_CREDENTIAL} ! -name '.*' | while IFS= read -r f; do
    echo "file \${f#"$d"/} $(sha256sum "$f" | cut -d ' ' -f 1)"
  done
  if [ -s "$d/${GRAFANA_ADMIN_CREDENTIAL}" ] && [ ! -L "$d/${GRAFANA_ADMIN_CREDENTIAL}" ]; then echo credential; fi
  break
done
for d in ${addonDir("alloy", "root")} ${addonDir("alloy", "login")}; do
  if [ -L "$d" ] || [ ! -f "$d/compose.yaml" ]; then continue; fi
  if [ -d "$d/${ALLOY_CONF_DIR}" ] && [ ! -L "$d/${ALLOY_CONF_DIR}" ]; then
    sv=0
    if [ -f "$d/${ALLOY_SHARED_VERSION_FILE}" ] && [ ! -L "$d/${ALLOY_SHARED_VERSION_FILE}" ]; then
      raw_sv=$(head -n 1 "$d/${ALLOY_SHARED_VERSION_FILE}")
      case "$raw_sv" in ''|*[!0-9]*) sv=0 ;; *) sv=$raw_sv ;; esac
    fi
    echo "alloyshared $sv"
    for f in "$d"/* "$d/${ALLOY_CONF_DIR}/${ALLOY_SERVER_CONFIG}"; do
      if [ -L "$f" ] || [ ! -f "$f" ]; then continue; fi
      case "\${f##*/}" in ${ALLOY_SECRET_FILES.join("|")}) continue ;; esac
      echo "alloyfile \${f##*/} $(sha256sum "$f" | cut -d ' ' -f 1)"
    done
    if [ -d "$d/${ALLOY_APPS_DIR}" ] && [ ! -L "$d/${ALLOY_APPS_DIR}" ]; then
      for ad in "$d/${ALLOY_APPS_DIR}"/*; do
        if [ -L "$ad" ] || [ ! -d "$ad" ]; then continue; fi
        a=\${ad##*/}
        case "$a" in ''|*[!a-z0-9-]*) continue ;; esac
        if [ -f "$ad/${ALLOY_DESTINATIONS_FILE}" ] && [ ! -L "$ad/${ALLOY_DESTINATIONS_FILE}" ]; then
          echo "alloyapp $a $(cat "$ad/${ALLOY_DESTINATIONS_FILE}")"
        else
          echo "alloyapp $a grafanaCloud"
        fi
        cf="$d/${ALLOY_CONF_DIR}/app-$a.alloy"
        if [ -f "$cf" ] && [ ! -L "$cf" ]; then
          echo "alloyappfile $a app-$a.alloy $(sha256sum "$cf" | cut -d ' ' -f 1)"
        fi
        nf="$ad/${ALLOY_NEEDS_FILE}"
        if [ -f "$nf" ] && [ ! -L "$nf" ]; then
          echo "alloyappfile $a ${ALLOY_NEEDS_FILE} $(sha256sum "$nf" | cut -d ' ' -f 1)"
        fi
        pg="$ad/${ALLOY_POSTGRES_HOST_FILE}"
        if [ -f "$pg" ] && [ ! -L "$pg" ]; then echo "alloyapppg $a $(head -n 1 "$pg")"; fi
      done
    fi
    break
  fi
  if [ -f "$d/${ALLOY_DESTINATIONS_FILE}" ]; then echo "alloy $(cat "$d/${ALLOY_DESTINATIONS_FILE}")"; else echo 'alloy grafanaCloud'; fi
  for f in "$d"/*; do
    if [ -L "$f" ] || [ ! -f "$f" ]; then continue; fi
    case "\${f##*/}" in ${ALLOY_SECRET_FILES.join("|")}) continue ;; esac
    echo "alloyfile \${f##*/} $(sha256sum "$f" | cut -d ' ' -f 1)"
  done
  pg="$d/${ALLOY_POSTGRES_HOST_FILE}"
  if [ -f "$pg" ] && [ ! -L "$pg" ]; then echo "alloypg $(head -n 1 "$pg")"; fi
  break
done`;

/**
 * Each app's GitHub Actions runner in its folder of /srv/runners: whether it registered, the
 * state of deploy's user service `opscrew-runner-<app>.service`, its version, and the label and
 * repository OpsCrew registered it with (in its own `.opscrew-runner`: the runner's `.runner`
 * holds no labels), and the SHA-256 of its unit in deploy's home. The service's state and the version (from the runner's own binary) are read as
 * deploy, its owner: through `runuser` when inspection runs as root, directly when the login is
 * deploy (a server OpsCrew created). Not yet checked on a real server (spike item 4): `.runner`,
 * and that `--version` prints only the version.
 */
const RUNNERS_HEAD = `${APP_NAME_FN}
if [ "$(id -u)" = 0 ]; then as_deploy() { runuser -u deploy -- "$@"; }; else as_deploy() { "$@"; }; fi
uid=$(id -u deploy 2>/dev/null) || uid=''
units="$(getent passwd deploy | cut -d: -f6)/.config/systemd/user"`;
const RUNNERS_SNIPPET = `${RUNNERS_HEAD}
if [ -n "$uid" ] && [ -d "${RUNNERS_DIR}" ] && [ ! -L "${RUNNERS_DIR}" ]; then
  for d in "${RUNNERS_DIR}"/*; do
    app_name "\${d##*/}" || continue
    if [ -L "$d" ] || [ ! -d "$d" ]; then continue; fi
    registered=no
    if [ -f "$d/.runner" ]; then registered=yes; fi
    state=$(as_deploy env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user is-active "opscrew-runner-\${d##*/}.service" 2>/dev/null) || true
    version=''
    if [ -x "$d/bin/Runner.Listener" ]; then
      version=$(as_deploy timeout 30 "$d/bin/Runner.Listener" --version </dev/null 2>/dev/null | tail -n 1) || version=''
    fi
    label=$(sed -n 's/^label=//p' "$d/.opscrew-runner" 2>/dev/null) || label=''
    url=$(sed -n 's/^url=//p' "$d/.opscrew-runner" 2>/dev/null) || url=''
    unit=-
    if [ -f "$units/opscrew-runner-\${d##*/}.service" ]; then
      unit=$(sha256sum "$units/opscrew-runner-\${d##*/}.service" | cut -d ' ' -f 1)
    fi
    echo "\${d##*/} $registered \${state:-inactive} \${version:--} \${label:--} \${url:--} $unit"
  done
fi`;

/** The deploy user's crontab in `$tab`, read as root or as deploy itself (none is empty). */
const DEPLOY_TAB = `tab=''
if [ "$(id -u)" = 0 ]; then tab=$(crontab -u deploy -l 2>/dev/null) || tab=''
elif [ "$(id -un)" = deploy ]; then tab=$(crontab -l 2>/dev/null) || tab=''
fi`;

/**
 * Each preview environment's recipe (feature 022), an app folder in /srv/apps with the preview
 * command: the SHA-256 of each of its files (never `values.env`, `previews.log` or dot-files),
 * whether `values.env` is there (never read), whether the previews' certificate and key are in
 * `/srv/edge/tls/<app>` (never read), the deploy user's cron lines that run its cleanup
 * (deploy's crontab, read as root or as deploy itself), and its previews, the folders
 * `/srv/apps/<app>-pr-<n>`. Never follows a symbolic link.
 */
export const PREVIEWS_SNIPPET = `${APP_NAME_FN}
${DEPLOY_TAB}
if [ -d "${APPS_DIR}" ] && [ ! -L "${APPS_DIR}" ]; then
  for d in "${APPS_DIR}"/*; do
    app=\${d##*/}
    app_name "$app" || continue
    if [ -L "$d" ] || [ -L "$d/bin" ] || [ -L "$d/${PREVIEW_COMMAND_FILE}" ] || [ ! -f "$d/${PREVIEW_COMMAND_FILE}" ]; then continue; fi
    echo "recipe $app"
    (cd "$d" && find . -type f ! -name '.*' ${RECIPE_LEFT_OUT_FIND}) | while IFS= read -r f; do
      echo "file $app \${f#./} $(sha256sum "$d/\${f#./}" | cut -d ' ' -f 1)"
    done
    if [ -f "$d/values.env" ] && [ ! -L "$d/values.env" ]; then echo "values $app"; fi
    t="${EDGE_DIR}/tls/$app"
    if [ ! -L "$t" ] && [ -f "$t/origin.pem" ] && [ -f "$t/origin.key" ]; then echo "tls $app"; fi
    printf '%s\\n' "$tab" | grep -E "[[:space:]]$d/${PREVIEW_COMMAND_FILE} gc$" | sed "s|^|cron $app |"
    for p in "$d"-pr-*; do
      n=\${p#"$d"-pr-}
      case "$n" in ''|0*|*[!0-9]*) continue ;; esac
      if [ -d "$p" ] && [ ! -L "$p" ]; then echo "preview $app $n"; fi
    done
  done
fi`;

/**
 * The apps whose scheduled snapshots (feature 024) have a line in the deploy user's crontab, one
 * per line: the name at the end of each line that ends in `snapshotScheduleTag(<app>)`.
 */
const SNAPSHOT_SCHEDULES_SNIPPET = `${DEPLOY_TAB}
printf '%s\\n' "$tab" | sed -n 's/.*${snapshotScheduleTag("")}\\([a-z0-9][a-z0-9-]*\\)$/\\1/p'`;

/** The apps whose folder in /srv/apps holds a snapshots folder (`snapshotsDir`), one per line. */
const SNAPSHOT_DIRS_SNIPPET = `${APP_NAME_FN}
if [ -d "${APPS_DIR}" ] && [ ! -L "${APPS_DIR}" ]; then
  for d in "${APPS_DIR}"/*; do
    app_name "\${d##*/}" || continue
    if [ -d "$d" ] && [ ! -L "$d" ] && [ -d "$d/.snapshots" ] && [ ! -L "$d/.snapshots" ]; then echo "\${d##*/}"; fi
  done
fi`;

/**
 * The game-server agent's data folders and log in the apps' folders in /srv/apps
 * (`GAME_DATA_ENTRIES`), each a folder or a file, one `<app> <name>` per line; never through a
 * symbolic link.
 */
const GAME_DATA_SNIPPET = `${APP_NAME_FN}
if [ -d "${APPS_DIR}" ] && [ ! -L "${APPS_DIR}" ]; then
  for d in "${APPS_DIR}"/*; do
    app_name "\${d##*/}" || continue
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    for g in ${GAME_DATA_ENTRIES.join(" ")}; do
      if { [ -d "$d/$g" ] || [ -f "$d/$g" ]; } && [ ! -L "$d/$g" ]; then echo "\${d##*/} $g"; fi
    done
  done
fi`;

/**
 * Each app's scheduled restore drills (the `drills` step): the deploy user's lines that end in
 * `drillScheduleTag(<app>)` (`cron <app> <line>`), and for each app folder in /srv/apps with its
 * recipe (`recipe <app>`, `.drill-recipe/`) the SHA-256 of each file there (never `values.env` or
 * dot-files) and the mode and SHA-256 of its `values.env` (never its content); then `left <app>`
 * when a drill's copy is there (`.drill/` in the folder, or `/srv/data/<app>-drill`). Never
 * follows a symbolic link.
 */
export const DRILLS_SNIPPET = `${APP_NAME_FN}
${DEPLOY_TAB}
printf '%s\\n' "$tab" | sed -n 's/^\\(.*${drillScheduleTag("")}\\([a-z0-9][a-z0-9-]*\\)\\)$/cron \\2 \\1/p'
if [ -d "${APPS_DIR}" ] && [ ! -L "${APPS_DIR}" ]; then
  for d in "${APPS_DIR}"/*; do
    app=\${d##*/}
    app_name "$app" || continue
    if [ -L "$d" ] || [ ! -d "$d" ]; then continue; fi
    r="$d/${DRILL_RECIPE}"
    if [ -d "$r" ] && [ ! -L "$r" ]; then
      echo "recipe $app"
      (cd "$r" && ${DRILL_FIND}) | while IFS= read -r f; do
        echo "file $app \${f#./} $(sha256sum "$r/\${f#./}" | cut -d ' ' -f 1)"
      done
      v="$r/${DRILL_VALUES}"
      if [ -f "$v" ] && [ ! -L "$v" ]; then echo "values $app $(stat -c %a "$v") $(sha256sum "$v" | cut -d ' ' -f 1)"; fi
    fi
    if [ -e "$d/${DRILL_DIR}" ] || [ -L "$d/${DRILL_DIR}" ] || [ -e "${DATA_DIR}/$app-drill" ] || [ -L "${DATA_DIR}/$app-drill" ]; then echo "left $app"; fi
  done
fi`;

/** OpsCrew's web filter: its files' SHA-256, its unit's state and its IPv6 table's SHA-256. */
const WEB_FILTER_SNIPPET = `${WEB_FILTER_TABLE6_HASH}
for f in script:${WEB_FILTER_SCRIPT} unit:${WEB_FILTER_UNIT} dropin:${WEB_FILTER_DROP_IN} nftdropin:${WEB_FILTER_NFT_DROP_IN}; do
  if [ -f "\${f#*:}" ]; then echo "file \${f%%:*} $(sha256sum "\${f#*:}" | cut -d ' ' -f 1)"; else echo "file \${f%%:*} -"; fi
done
echo "enabled $(systemctl is-enabled ${WEB_FILTER_SERVICE} 2>/dev/null)"
echo "active $(systemctl is-active ${WEB_FILTER_SERVICE} 2>/dev/null)"
echo "table6 $(table6_hash)"`;

/** OpsCrew's SSH firewall: nft, its files, its unit and its table (see `parseSshFirewall`). */
const SSH_FIREWALL_SNIPPET = `${SSH_FIREWALL_FUNCTIONS}
if command -v nft >/dev/null 2>&1; then echo 'nft yes'; else echo 'nft no'; fi
for f in rules:${SSH_FIREWALL_RULES} unit:${SSH_FIREWALL_UNIT}; do
  if [ -f "\${f#*:}" ]; then echo "file \${f%%:*} $(sha256sum "\${f#*:}" | cut -d ' ' -f 1)"; else echo "file \${f%%:*} -"; fi
done
echo "enabled $(systemctl is-enabled ${SSH_FIREWALL_SERVICE} 2>/dev/null)"
echo "table $(nft_table)"`;

/**
 * OpsCrew's private networks, as the `network` step checks them (see `parseNetworkState`): the
 * drop-in's SHA-256, and for each interface with a configuration its SHA-256, its key file's
 * public key (never the key), its unit, addresses and peers. Root only.
 */
const NETWORK_SNIPPET = `# The file's SHA-256, or - when it is missing.
sum_or_dash() { if [ -f "$1" ]; then sha256sum "$1" | cut -d ' ' -f 1; else echo -; fi; }
# Whether the unit $2 is enabled and active: "$1 enabled yes|no", then "$1 active yes|no".
unit_state() {
  if [ "$(systemctl is-enabled "$2")" = enabled ]; then echo "$1 enabled yes"; else echo "$1 enabled no"; fi
  if systemctl is-active --quiet "$2"; then echo "$1 active yes"; else echo "$1 active no"; fi
}
echo "dropin $(sum_or_dash ${NETWORK_DROP_IN})"
for conf in ${WIREGUARD_DIR}/wg-opscrew*.conf; do
  [ -f "$conf" ] || continue
  name=\${conf##*/}
  name=\${name%.conf}
  case "\${name#wg-opscrew}" in ''|*[!0-9]*) continue ;; esac
  echo "iface $name config $(sum_or_dash "$conf")"
  pub=$(wg pubkey < "${WIREGUARD_DIR}/$name.key") || pub=''
  echo "iface $name key \${pub:--}"
  unit_state "iface $name" "wg-quick@$name.service"
  ip -4 -o addr show dev "$name" | awk -v name="$name" '{ print "iface " name " address " $4 }'
  wg show "$name" peers | sed "s/^/iface $name peer /"
  wg show "$name" preshared-keys | awk -v name="$name" '$2 != "(none)" && $2 != "" { print "iface " name " pskpeer " $1 }'
done
echo "filterunit $(sum_or_dash ${NETWORK_FILTER_UNIT})"
for script in ${NETWORK_FILTER_SCRIPT_PREFIX}wg-opscrew*; do
  [ -f "$script" ] || continue
  name=\${script#${NETWORK_FILTER_SCRIPT_PREFIX}}
  case "\${name#wg-opscrew}" in ''|*[!0-9]*) continue ;; esac
  echo "filter $name script $(sum_or_dash "$script")"
  echo "filter $name dropin $(sum_or_dash "${networkFilterDropInPath("$name")}")"
  unit_state "filter $name" "${networkFilterService("$name")}"
  if iptables -w -C DOCKER-USER -j "${networkFilterChain("$name")}" 2>/dev/null; then echo "filter $name jump yes"; else echo "filter $name jump no"; fi
  iptables -w -S "${networkFilterChain("$name")}" 2>/dev/null | sed "s/^/filter $name rule /"
done`;

/**
 * `docker_info`: true when a running Docker answered `docker info`, whose JSON (one line) it keeps
 * in `$docker_info_json`. Docker is asked once per script: the sections share one shell, and each
 * that reads it starts with this function. `{{json .}}` never fails on a field an older Docker
 * lacks (`FirewallBackend` before 28.2), as a template naming that field would.
 */
const DOCKER_INFO_FN = `docker_info() {
  if [ -z "\${docker_info_json+x}" ]; then
    docker_info_json=$(docker_up && docker info --format '{{json .}}') || docker_info_json=''
  fi
  [ -n "$docker_info_json" ]
}`;

/** The value of `"<key>":"<value>"` in {@link DOCKER_INFO_FN}'s JSON (`$1`, a key of one word). */
const DOCKER_INFO_TEXT_FN = `${DOCKER_INFO_FN}
docker_info_text() {
  printf '%s\\n' "$docker_info_json" | sed -n "s/.*\\"$1\\":\\"\\([^\\"]*\\)\\".*/\\1/p"
}`;

/**
 * The devices of `/srv` (or `/` without it) and of Docker's data root (`/var/lib/docker`, or
 * `/var/lib` before Docker made it, where it will be), then each `mmcblk` disk's type.
 */
export const STORAGE_SNIPPET = `${DOCKER_INFO_TEXT_FN}
src_of() { findmnt -n -o SOURCE -T "$1" | head -n 1; }
p=/srv
[ -d "$p" ] || p=/
echo "srv $(src_of "$p")"
d=''
if docker_info; then d=$(docker_info_text DockerRootDir); fi
[ -n "$d" ] || d=/var/lib/docker
[ -d "$d" ] || d=/var/lib
echo "docker $(src_of "$d")"
for f in /sys/block/mmcblk*/device/type; do
  [ -f "$f" ] || continue
  b=\${f#/sys/block/}
  echo "type \${b%%/*} $(head -n 1 "$f")"
done`;

/**
 * Under-voltage: `vcgencmd get_throttled`, else, on a board (`/proc/device-tree/model`), this
 * boot's kernel lines about the voltage.
 */
export const POWER_SNIPPET = `t=$(vcgencmd get_throttled) || t=''
case "$t" in
  throttled=0x*) printf 'vcgencmd %s\\n' "$t" ;;
  *)
    if [ -f /proc/device-tree/model ] && journalctl -k -b -n 0 --no-pager >/dev/null; then
      echo kernel-log
      journalctl -k -b -o cat --no-pager | grep -E 'Undervoltage detected|Voltage normali[sz]ed' | tail -n 50
    else
      false
    fi ;;
esac`;

/**
 * Each address updater instance, by its config `/etc/opscrew/dns-updater/<app>.json`: the config
 * on one line (it holds no secret and no address) with the file's mode and owner, its token file's
 * mode, owner and SHA-256 (never its content), its timer's state, and its state file on one line.
 * Never follows a link.
 */
export const DNS_UPDATERS_SNIPPET = `${APP_NAME_FN}
for f in "${DNS_UPDATER_CONFIG_DIR}"/*.json; do
  if [ -L "$f" ] || [ ! -f "$f" ]; then continue; fi
  app=\${f##*/}
  app=\${app%.json}
  app_name "$app" || continue
  printf 'config %s ' "$app"
  head -c ${DNS_UPDATER_READ_BYTES + 1} "$f" | tr '\\r\\n' '  '
  echo
  echo "file $app $(stat -c '%a %U' "$f")"
  t="${DNS_UPDATER_CONFIG_DIR}/$app.token"
  if [ -f "$t" ] && [ ! -L "$t" ]; then
    echo "token $app $(stat -c '%a %U' "$t") $(sha256sum "$t" | cut -d ' ' -f 1)"
  else
    echo "token $app absent"
  fi
  en=$(systemctl is-enabled "opscrew-dns-updater@$app.timer") || true
  ac=$(systemctl is-active "opscrew-dns-updater@$app.timer") || true
  echo "timer $app \${en:--} \${ac:--}"
  s="${DNS_UPDATER_STATE_DIR}/$app/state.json"
  if [ -f "$s" ] && [ ! -L "$s" ]; then
    printf 'state %s ' "$app"
    head -c ${DNS_UPDATER_READ_BYTES + 1} "$s" | tr '\\r\\n' '  '
    echo
  fi
done`;

/**
 * Root-owned game-server bounds manifests (`/etc/opscrew/game-agent/<app>/bounds.json`): prints
 * `<app> <sha256>` for each regular non-symlink `0:0:644` file so `planHost` settles to `in-place`
 * when matching and plans removal when disabled (ADR 0043 D1, review-177 M1).
 */
export const GAME_AGENT_BOUNDS_SNIPPET = `${APP_NAME_FN}
if [ -d "${GAME_AGENT_HOST_DIR}" ] && [ ! -L "${GAME_AGENT_HOST_DIR}" ]; then
  for d in "${GAME_AGENT_HOST_DIR}"/*; do
    app=\${d##*/}
    app_name "$app" || continue
    if [ -L "$d" ] || [ ! -d "$d" ]; then continue; fi
    f="$d/bounds.json"
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      owner=$(stat -c '%u:%g:%a' "$f" 2>/dev/null || echo '')
      if [ "$owner" = "0:0:644" ]; then
        echo "$app $(sha256sum "$f" | cut -d ' ' -f 1)"
      fi
    fi
  done
fi`;

/**
 * Copy-control forced command script (`/usr/local/sbin/opscrew-copy-control`): prints its mode,
 * owner, SHA-256, and line-2 version comment when present (never follows a symlink).
 */
export const COPY_CONTROL_SNIPPET = `if [ -f "${COPY_CONTROL_SCRIPT}" ] && [ ! -L "${COPY_CONTROL_SCRIPT}" ]; then
  echo "script $(stat -c '%a %U:%G' "${COPY_CONTROL_SCRIPT}") $(sha256sum "${COPY_CONTROL_SCRIPT}" | cut -d ' ' -f 1)"
  v=$(sed -n '2s/^# opscrew-copy-control version //p' "${COPY_CONTROL_SCRIPT}")
  if [ -n "$v" ]; then echo "version $v"; fi
fi`;

/**
 * The updater's shared files: the script's and the template units' mode, owner and SHA-256, the
 * config folder's mode and owner, and the script's version (its line 2). Never follows a link.
 */
export const DNS_UPDATER_FILES_SNIPPET = `hashed() {
  if [ -f "$2" ] && [ ! -L "$2" ]; then echo "$1 $(stat -c '%a %U' "$2") $(sha256sum "$2" | cut -d ' ' -f 1)"; fi
}
hashed script ${DNS_UPDATER_SCRIPT}
hashed service ${DNS_UPDATER_SERVICE_UNIT}
hashed timer ${DNS_UPDATER_TIMER_UNIT}
if [ -d ${DNS_UPDATER_CONFIG_DIR} ] && [ ! -L ${DNS_UPDATER_CONFIG_DIR} ]; then echo "dir $(stat -c '%a %U' ${DNS_UPDATER_CONFIG_DIR})"; fi
if [ -f ${DNS_UPDATER_SCRIPT} ] && [ ! -L ${DNS_UPDATER_SCRIPT} ]; then
  sed -n '2s/^# opscrew-dns-updater version \\([0-9][0-9]*\\)$/version \\1/p' ${DNS_UPDATER_SCRIPT}
fi`;

/** Directory services that log users in without local passwords or keys OpsCrew can see. */
const DIRECTORY_PAM = "pam_(sss|ldap|krb5|winbind)";
const PAM_FILES = [
  "/etc/pam.d/common-auth",
  "/etc/pam.d/common-account",
  "/etc/pam.d/sshd",
  "/etc/pam.d/system-auth",
  "/etc/pam.d/password-auth",
];

const SWARM_STACKS_FAILED = "---OPSCREW_SWARM_STACKS_FAILED---";

/** Read-only inspection commands, one section each. */
export const INSPECT_SECTIONS: readonly (readonly [string, string])[] = [
  // Under sudo, SUDO_USER names the login that ran it.
  ["whoami", `printf '%s\\n' "\${SUDO_USER:-$(id -un)}"`],
  ["os-release", "cat /etc/os-release"],
  ["dpkg-arch", "dpkg --print-architecture"],
  ["uname", "uname -m"],
  ["nproc", "nproc"],
  ["cpu-flags", "grep -m1 -E '^flags[[:space:]]*:' /proc/cpuinfo"],
  // The release, the build (it names Ubuntu) and, on Ubuntu, the version its kernel comes from.
  ["kernel", "uname -r && uname -v && { cat /proc/version_signature 2>/dev/null || :; }"],
  ["free", "free -b"],
  ["df", "df -P -B1 /"],
  ["systemd", "test -d /run/systemd/system"],
  ["flock", "command -v flock"],
  ["gpg", "command -v gpg"],
  ["addresses", "ip -o addr show scope global"],
  ["sshd", "sshd -T"],
  ["openssh", "ssh -V 2>&1"],
  [
    "sshd-include",
    "grep -Eis '^[[:space:]]*include[[:space:]].*sshd_config\\.d/' /etc/ssh/sshd_config",
  ],
  ["sshd-dropin", `cat ${SSHD_DROP_IN}`],
  ["logins-nss", "grep -E '^[[:space:]]*passwd:' /etc/nsswitch.conf"],
  [
    "logins-pam",
    `grep -hE '^[[:space:]]*[^#[:space:]].*${DIRECTORY_PAM}\\.so' ${PAM_FILES.join(" ")} | grep -oE '${DIRECTORY_PAM}' | sort -u`,
  ],
  ["dpkg-interrupted", "ls -A /var/lib/dpkg/updates"],
  ["listeners", "ss -H -ltnup"],
  ["linuxgsm-pids", LINUXGSM_PIDS_SNIPPET],
  // The private network's facts, read without root: the WireGuard interfaces and the routes.
  ["wireguard", "ip -o link show type wireguard"],
  ["routes", "ip -4 route show"],
  [
    "units",
    `for u in firewalld nftables docker fail2ban; do printf '%s %s\\n' "$u" "$(systemctl is-active "$u" 2>/dev/null)"; done`,
  ],
  ["docker-daemon", `cat ${DOCKER_DAEMON_JSON_PATH}`],
  ["fail2ban-jail", `cat ${FAIL2BAN_JAIL_PATH}`],
  ["fail2ban-sshd", "fail2ban-client status sshd"],
  ["upgrades-enabled", "systemctl is-enabled unattended-upgrades"],
  ["ready", `test -f ${READY_FLAG}`],
  ["ufw-status", "ufw status"],
  ["ufw-added", "ufw show added"],
  ["ufw-defaults", "grep -E '^(DEFAULT_(INPUT|OUTPUT|FORWARD)_POLICY|IPV6)=' /etc/default/ufw"],
  ["iptables", "iptables-save"],
  ["ip6tables", "ip6tables-save"],
  ["nft", "nft list ruleset"],
  ["snap-docker", "snap list docker"],
  [
    "packages",
    `dpkg-query -W -f='\${Package}|\${Status}|\${Version}\\n' ${INSPECTED_PACKAGES.join(" ")}`,
  ],
  // Client-only commands; everything that talks to dockerd waits for docker_up so a stopped
  // daemon is never started by docker.socket just because OpsCrew looked.
  ["docker-cli", "docker --version"],
  ["docker-server", "docker_up && docker version --format '{{.Server.Version}}'"],
  ["docker-compose", "docker compose version --short"],
  ["docker-buildx", "docker buildx version"],
  ["docker-exec", "systemctl show -p ExecStart -p Environment docker"],
  ["docker-swarm", `${DOCKER_INFO_TEXT_FN}\ndocker_info && docker_info_text LocalNodeState`],
  [
    "docker-swarm-stacks",
    `${DOCKER_INFO_TEXT_FN}
if docker_info && [ "$(docker_info_text LocalNodeState)" = "active" ] && printf '%s\\n' "$docker_info_json" | grep -q '"ControlAvailable":true'; then
  docker stack ls --format '{{.Name}}' || echo '${SWARM_STACKS_FAILED}'
fi`,
  ],
  [
    "docker-sources",
    "grep -ls 'download.docker.com' /etc/apt/sources.list /etc/apt/sources.list.d/*",
  ],
  [
    "containers",
    `docker_up && docker ps -a --format '{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Ports}}|{{.State}}|{{.Networks}}'`,
  ],
  ["volumes", `docker_up && docker volume ls --format '{{.Label "com.docker.compose.project"}}'`],
  ["users", USERS_SNIPPET],
  ["deploy", "getent passwd deploy >/dev/null && id -nG deploy"],
  [
    "deploy-keys",
    `h=$(getent passwd deploy | cut -d: -f6) && [ -n "$h" ] && cat "$h/.ssh/authorized_keys"`,
  ],
  ["dirs", DIRS_SNIPPET],
  ["runtime-files", RUNTIME_FILES_SNIPPET],
  ["sysctl", SYSCTL_SNIPPET],
  [
    "ipv6",
    `if ip -6 route show default 2>/dev/null | grep -q .; then echo route; fi
if [ "$(cat /proc/sys/net/ipv6/conf/all/forwarding 2>/dev/null)" = 1 ]; then echo forwarding; fi
if [ -e ${IPV6_APPROVED_FILE} ]; then echo approved; fi`,
  ],
  [
    "apt-periodic",
    "apt-config dump | grep -E '^APT::Periodic::(Update-Package-Lists|Unattended-Upgrade) '",
  ],
  ["apps", APPS_SNIPPET],
  ["record", `cat ${RECORD_PATH}`],
  [
    "pending-undo",
    `for u in sshd ufw ssh-firewall; do printf '%s %s\\n' "$u" "$(systemctl is-active "opscrew-undo-$u.timer" 2>/dev/null)"; done`,
  ],
  ["addons", ADDONS_SNIPPET],
  ["monitoring", MONITORING_SNIPPET],
  ["runners", RUNNERS_SNIPPET],
  ["platform-runners", `${RUNNERS_HEAD}\n${PLATFORM_RUNNERS_LOOP}`],
  ["runner-sops", `${APP_NAME_FN}\n${RUNNER_SOPS_SNIPPET}`],
  ["runner-keys", `${APP_NAME_FN}\n${RUNNER_KEYS_SNIPPET}`],
  ["previews", PREVIEWS_SNIPPET],
  ["snapshot-schedules", SNAPSHOT_SCHEDULES_SNIPPET],
  ["snapshot-dirs", SNAPSHOT_DIRS_SNIPPET],
  ["game-data", GAME_DATA_SNIPPET],
  ["drills", DRILLS_SNIPPET],
  ["web-filter", WEB_FILTER_SNIPPET],
  [
    "docker-firewall",
    `${DOCKER_INFO_FN}
docker_info && printf '%s\\n' "$docker_info_json" | sed -n 's/.*"FirewallBackend":\\({[^}]*}\\).*/\\1/p'`,
  ],
  ["ssh-connection", `${SSH_FIREWALL_FUNCTIONS}\nssh_connection`],
  ["ssh-firewall", SSH_FIREWALL_SNIPPET],
  ["board", "tr -d '\\000' < /proc/device-tree/model"],
  ["storage", STORAGE_SNIPPET],
  ["power", POWER_SNIPPET],
  ["dns-updaters", DNS_UPDATERS_SNIPPET],
  ["dns-updater-files", DNS_UPDATER_FILES_SNIPPET],
  ["uptime-report", UPTIME_REPORT_SNIPPET],
  ["crash-loop", CRASH_LOOP_INSPECT_SNIPPET],
  ["tuning", TUNING_SNIPPET],
  ["autoscale", AUTOSCALE_INSPECT_SNIPPET],
  ["game-agent-bounds", GAME_AGENT_BOUNDS_SNIPPET],
  [
    "native-game-agents",
    `${APP_NAME_FN}
for file in ${LINUXGSM_SYSTEMD_DIR}/opscrew-game-agent-*.service; do
  [ -f "$file" ] && [ ! -L "$file" ] || continue
  [ "$(stat -c '%u' "$file")" = 0 ] && [ "$(head -n 1 "$file")" = '${LINUXGSM_UNIT_HEADER}' ] || continue
  app=\${file##*/opscrew-game-agent-}
  app=\${app%.service}
  app_name "$app" && echo "$app"
done`,
  ],
  [
    "linuxgsm",
    `${APP_NAME_FN}
for file in ${LINUXGSM_SYSTEMD_DIR}/opscrew-gamesrv-*.service; do
  [ -f "$file" ] && [ ! -L "$file" ] || continue
  [ "$(stat -c '%u' "$file")" = 0 ] && [ "$(head -n 1 "$file")" = '${LINUXGSM_UNIT_HEADER}' ] || continue
  app=\${file##*/opscrew-gamesrv-}
  app=\${app%.service}
  app_name "$app" && echo "$app unit"
done
if [ -d ${LINUXGSM_ROOT_DIR} ] && [ ! -L ${LINUXGSM_ROOT_DIR} ]; then
  for dir in ${LINUXGSM_ROOT_DIR}/*; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    app=\${dir##*/}
    app_name "$app" && echo "$app home" || continue
    # A Steam login OpsCrew wrote (#636), looked for as the game's user, whose files these are.
    owner=$(stat -c '%U' "$dir")
    [ "$owner" != root ] && [ "$owner" != UNKNOWN ] || continue
    if runuser -u "$owner" -- timeout -k 2s 10s /bin/sh -c '[ ! -L "$1/lgsm" ] && [ ! -L "$1/lgsm/config-lgsm" ] && cd "$1/lgsm/config-lgsm" || exit 1
for file in */secrets-*.cfg; do
  [ ! -L "\${file%%/*}" ] && [ -f "$file" ] && [ ! -L "$file" ] && grep -Fxq -- "$2" "$file" && exit 0
done
exit 1' opscrew "$dir" '${STEAM_LOGIN_BEGIN}' </dev/null 2>/dev/null; then echo "$app steam"; fi
  done
fi
if [ -d ${LINUXGSM_ETC_DIR} ] && [ ! -L ${LINUXGSM_ETC_DIR} ]; then
  for file in ${LINUXGSM_ETC_DIR}/*.env; do
    [ -e "$file" ] || [ -L "$file" ] || continue
    app=\${file##*/}
    app=\${app%.env}
    app_name "$app" && echo "$app env"
  done
fi
for file in ${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-journal-* ${LINUXGSM_SUDOERS_DIR}/opscrew-linuxgsm-journal-*; do
  [ -f "$file" ] && [ ! -L "$file" ] || continue
  [ "$(stat -c '%u' "$file")" = 0 ] || continue
  app=\${file##*/opscrew-linuxgsm-journal-}
  app_name "$app" && echo "$app journal"
done
getent passwd 2>/dev/null | awk -F: '$1 ~ /^gamesrv-/ { print "user " $1 }' || true`,
  ],
  ["copy-control", COPY_CONTROL_SNIPPET],
  ["tailscale", TAILSCALE_INSPECT_SNIPPET],
];

/** A read-only script of `sections`, each printed under its mark (a failing one never stops the rest). */
export function sectionsScript(
  name: string,
  sections: readonly (readonly [string, string])[],
): string {
  const body = sections
    .map(
      ([section, command]) =>
        `printf '\\n${SECTION_MARK}%s\\n' '${section}'\n{\n${command}\n} 2>/dev/null\nprintf '\\n${EXIT_MARK}%s\\n' "$?"`,
    )
    .join("\n");
  const helpers = "docker_up() { systemctl is-active --quiet docker 2>/dev/null; }";
  return buildScript(name, {}, `${helpers}\n${body}`, { tolerant: true });
}

/** The single read-only inspection script (tolerant: a failing probe never stops the others). */
export function inspectScript(): string {
  return sectionsScript("inspect", INSPECT_SECTIONS);
}

/**
 * The sections {@link inspectRunners} reads: the server's architecture, the runners, and whether
 * the server's first boot made `/srv/runners` deploy's and lets deploy linger.
 */
const RUNNER_SECTIONS = [
  ...INSPECT_SECTIONS.filter(([name]) =>
    [
      "dpkg-arch",
      "gpg",
      "runners",
      "platform-runners",
      "runner-sops",
      "runner-keys",
      "drills",
    ].includes(name),
  ),
  [
    "runners-prepared",
    `[ -d "${RUNNERS_DIR}" ] && [ ! -L "${RUNNERS_DIR}" ] && [ -w "${RUNNERS_DIR}" ] && [ -e /var/lib/systemd/linger/deploy ]`,
  ],
] as const;

/** The read-only script of {@link inspectRunners}. */
export function inspectRunnersScript(): string {
  return sectionsScript("runners.inspect", RUNNER_SECTIONS);
}

/**
 * The read-only script `inspectHost` runs as root (as the apply does: root, sudo or Docker) for
 * the private networks' state and ufw's added rules, and with `apps` the apps' records and the
 * uptime report too (root's only, in 0700 folders, so the login that becomes root only through
 * Docker reads them there).
 */
export function networkInspectScript(options: { apps?: boolean } = {}): string {
  const rootOnly = new Set(["apps", "uptime-report", "game-agent-bounds"]);
  return sectionsScript("network.inspect", [
    ["network", NETWORK_SNIPPET],
    ...INSPECT_SECTIONS.filter(
      ([name]) => name === "ufw-added" || (options.apps === true && rootOnly.has(name)),
    ),
  ]);
}

/** Read-only: the apps' records, as the inspection prints them (see {@link parseAppRecords}). */
export function readAppsScript(): string {
  return buildScript("apps.read", {}, APPS_SNIPPET, { tolerant: true });
}

async function run(remote: RemoteExec, call: RemoteCall, timeoutMs: number) {
  try {
    return await remote.run(call.command, callOptions(call, timeoutMs));
  } catch (error) {
    throw new OpsCrewError("COMMAND_FAILED", "OpsCrew could not run its checks on the server.", {
      hint: "Check that the server is reachable over SSH with your key, then try again.",
      cause: error,
    });
  }
}

function section(sections: Map<string, Section>, name: string): Section {
  return sections.get(name) ?? { text: "", exit: 127 };
}

function ok(sections: Map<string, Section>, name: string): string {
  const found = section(sections, name);
  return found.exit === 0 ? found.text : "";
}

/** Every app's runner: another platform's where its folder says so, GitHub's otherwise, with its `.sops` facts when present. */
function allRunners(sections: Map<string, Section>): RunnerFact[] {
  const others = parsePlatformRunners(section(sections, "platform-runners").text);
  const sopsMap = parseRunnerSops(section(sections, "runner-sops").text);
  const keys = parseRunnerKeys(section(sections, "runner-keys").text);
  return parseRunners(section(sections, "runners").text).map((runner) => {
    const base = others.find((other) => other.app === runner.app) ?? runner;
    const sops = sopsMap.get(base.app);
    return sops === undefined ? base : { ...base, sops: { ...sops, ...keys.get(base.app) } };
  });
}

/** `gpg: false` for a server that was asked and has none. */
const missingGpg = (sections: Map<string, Section>): { gpg?: false } =>
  sections.has("gpg") && section(sections, "gpg").exit !== 0 ? { gpg: false } : {};

/** Whether `/etc/docker/daemon.json` is absent, OpsCrew's settings (as JSON), or the user's. */
function daemonJson(found: Section): "absent" | "opscrew" | "other" {
  if (found.exit !== 0) return "absent";
  const ours = canonicalJson(JSON.parse(DOCKER_DAEMON_JSON));
  const theirs = parseJson(found.text, (value) => canonicalJson(value));
  return theirs === ours ? "opscrew" : "other";
}

function parseJson<T>(text: string, parse: (value: unknown) => T | undefined): T | undefined {
  try {
    return parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * How Docker filters its published ports, from `/etc/docker/daemon.json`, its unit's command line
 * and environment (`systemctl show -p ExecStart -p Environment docker`) and `docker info`
 * (`FirewallBackend`, Docker 28.2+): iptables (the default), its nftables backend, or not at all
 * (`iptables: false`).
 */
export function dockerFirewall(input: { daemonJson: Section; execStart: string; info: string }): {
  backend: "iptables" | "nftables" | "off";
} {
  const settings =
    input.daemonJson.exit === 0
      ? (parseJson(input.daemonJson.text, (value) => (isRecord(value) ? value : undefined)) ?? {})
      : {};
  const flags = input.execStart;
  const driver = /"Driver"\s*:\s*"([a-z+]+)"/.exec(input.info)?.[1] ?? "";
  const nftables =
    settings["firewall-backend"] === "nftables" ||
    /--firewall-backend[= ]nftables\b/.test(flags) ||
    /\bDOCKER_FIREWALL_BACKEND=nftables\b/.test(flags) ||
    driver.startsWith("nftables");
  const off = settings.iptables === false || /--iptables[= ]false\b/.test(flags);
  return { backend: nftables ? "nftables" : off ? "off" : "iptables" };
}

/** `$SSH_CONNECTION` (`<address> <port> <server address> <server port>`), null when unreadable. */
function parseSshConnection(text: string): HostFacts["sshClient"] {
  const [address, , , port] = text.trim().split(/\s+/);
  const number = Number(port);
  return address && Number.isInteger(number) && number > 0 && number < 65536
    ? { address, port: number }
    : null;
}

/** OpsCrew's SSH firewall, from its section (see `SSH_FIREWALL_SNIPPET`). */
function parseSshFirewall(text: string): HostFacts["sshFirewall"] {
  const values = new Map<string, string>();
  for (const line of linesOf(text)) {
    const [kind = "", ...rest] = line.split(" ");
    const value = rest.join(" ");
    if (kind === "file") values.set(rest[0] ?? "", rest[1] ?? "");
    else values.set(kind, value);
  }
  const hash = (name: string) => {
    const value = values.get(name);
    return value !== undefined && /^[0-9a-f]{64}$/.test(value) ? value : null;
  };
  return {
    nft: values.get("nft") === "yes",
    table: values.get("table") || null,
    files: { rules: hash("rules"), unit: hash("unit") },
    enabled: values.get("enabled") === "enabled",
  };
}

/** OpsCrew's web filter files and unit state, from its section. */
function webFilterFiles(
  text: string,
): Pick<WebFilterFacts, "files" | "enabled" | "active" | "table6"> {
  const values = new Map<string, string>();
  for (const line of linesOf(text)) {
    const [kind, name, value] = line.split(/\s+/);
    if (kind === "file" && name && value) values.set(name, value);
    else if ((kind === "enabled" || kind === "active" || kind === "table6") && name) {
      values.set(kind, name);
    }
  }
  const hash = (name: string) => {
    const value = values.get(name);
    return value !== undefined && /^[0-9a-f]{64}$/.test(value) ? value : null;
  };
  const nftDropIn = hash("nftdropin");
  const table6 = hash("table6");
  return {
    files: {
      script: hash("script"),
      unit: hash("unit"),
      dropIn: hash("dropin"),
      ...(nftDropIn === null ? {} : { nftDropIn }),
    },
    enabled: values.get("enabled") === "enabled",
    active: values.get("active") === "active",
    ...(table6 === null ? {} : { table6 }),
  };
}

/** Builds `HostFacts` from the inspection output. Exported for tests. */
export function factsFromOutput(output: string, privilege: HostFacts["privilege"]): HostFacts {
  const sections = splitSections(output);
  const os = parseOsRelease(ok(sections, "os-release"));
  const units = parsePairs(section(sections, "units").text);
  const packages = parseDpkg(section(sections, "packages").text);

  const sshdSettings = parseSshdT(ok(sections, "sshd"));
  const dropIn = section(sections, "sshd-dropin");
  const sshd = sshdSettings && {
    ...sshdSettings,
    dropInIncluded: section(sections, "sshd-include").exit === 0,
    dropIn: dropIn.exit === 0 ? dropIn.text : null,
    version: parseOpensshVersion(section(sections, "openssh").text),
  };

  const ufwStatus = section(sections, "ufw-status");
  const ufw: HostFacts["firewall"]["ufw"] = !packages.has("ufw")
    ? "absent"
    : /^Status:\s*active\b/m.test(ufwStatus.text)
      ? "active"
      : "inactive";

  const text = (name: string) => section(sections, name).text;
  const containers = parseContainers(ok(sections, "containers"));
  const nativeGameAgents = parseAppNames(text("native-game-agents"));
  const linuxGsm = parseLinuxGsmInstalls(text("linuxgsm"));
  const linuxGsmUsers = parseLinuxGsmUsers(text("linuxgsm"));
  const volumeProjects = [...new Set(linesOf(ok(sections, "volumes")))];
  const addons = parseAddons(text("addons"));
  const monitoring = parseMonitoring(text("monitoring"));
  const stackContainers = containers
    .filter((container) => container.project === ADDON_PROJECTS.monitoring)
    .map(({ name, running }) => ({ name, running }));
  const deployKeys = linesOf(ok(sections, "deploy-keys")).filter((line) => !line.startsWith("#"));
  const checkLine = new RegExp(CHECK_KEY_LINE_RE);
  /** The repositories of the check keys in `form`, from their comments. */
  const checkRepositories = (form: RegExp) =>
    deployKeys
      .filter((line) => form.test(line))
      .map((line) => line.slice(line.lastIndexOf(CHECK_KEY_COMMENT) + CHECK_KEY_COMMENT.length));
  const standbyCheckKeys = checkRepositories(new RegExp(STANDBY_CHECK_KEY_LINE_RE));
  const oldCheckLine = new RegExp(OLD_CHECK_KEY_LINE_RE);
  const previewLine = new RegExp(PREVIEW_KEY_LINE_RE);
  const copyControlLine = new RegExp(COPY_CONTROL_KEY_LINE_RE);
  const unlockLine = new RegExp(UNLOCK_KEY_LINE_RE);
  const addon = (name: string, project: string) => {
    const found = addons.get(name);
    return {
      installed: found?.installed ?? false,
      composeSha256: found?.composeSha256 ?? null,
      running: containers.some((container) => container.project === project && container.running),
      secretFile: found?.secretFile ?? false,
      dataVolume: volumeProjects.includes(project),
      tunnelId: found?.tunnelId ?? null,
    };
  };
  const nss = parseNsswitchPasswd(ok(sections, "logins-nss"));
  const pam = linesOf(ok(sections, "logins-pam"));
  const directoryLogins = [
    ...nss.map((source) => `${source} in /etc/nsswitch.conf`),
    ...pam.map((module) => `${module} in PAM`),
    ...(sshdSettings?.authorizedKeysCommand ? ["sshd's AuthorizedKeysCommand"] : []),
  ];

  const dockerCli = ok(sections, "docker-cli");
  const repoVersion = packages.get("docker-ce");
  let kind: HostFacts["docker"]["kind"] = "absent";
  if (section(sections, "snap-docker").exit === 0) kind = "snap";
  else if (packages.has("podman-docker") || /podman/i.test(dockerCli)) kind = "podman";
  else if (repoVersion !== undefined) kind = "docker-repo";
  else if (packages.has("docker.io")) kind = "distro";
  else if (section(sections, "docker-cli").exit === 0) kind = "other";
  // The package version (`5:28.5.1-1~ubuntu.24.04~noble`), else what the daemon reports.
  const version = engineVersion(
    kind === "docker-repo" ? (repoVersion ?? "") : ok(sections, "docker-server"),
  );

  const record = section(sections, "record");
  const recordValue =
    record.exit === 0
      ? parseJson(record.text, (value) => HostRecordSchema.safeParse(value).data)
      : undefined;
  const pending = parsePairs(text("pending-undo"));
  const deploy = section(sections, "deploy");
  const listeners = parseSs(
    text("listeners"),
    (privilege === "root" || privilege === "sudo") && section(sections, "listeners").exit === 0
      ? ok(sections, "linuxgsm-pids")
      : "",
  );

  const swarmStackLines = linesOf(ok(sections, "docker-swarm-stacks"));
  const swarmStacksCheckFailed = swarmStackLines.includes(SWARM_STACKS_FAILED);
  const swarmStacks = [
    ...new Set(swarmStackLines.filter((line) => line !== SWARM_STACKS_FAILED)),
  ].sort();
  const facts = {
    user: ok(sections, "whoami").trim(),
    privilege,
    os,
    arch: ok(sections, "dpkg-arch").trim(),
    machine: ok(sections, "uname").trim(),
    cpus: Number.parseInt(ok(sections, "nproc").trim(), 10) || 0,
    avx: parseAvx(ok(sections, "cpu-flags")),
    kernel: parseKernel(ok(sections, "kernel")),
    memoryBytes: parseFree(ok(sections, "free")),
    diskFreeBytes: parseDf(ok(sections, "df")),
    systemd: section(sections, "systemd").exit === 0,
    flock: section(sections, "flock").exit === 0,
    ...missingGpg(sections),
    addresses: parseAddresses(ok(sections, "addresses")),
    sshd,
    listeners,
    wireguardInterfaces: parseWireguardLinks(ok(sections, "wireguard")),
    udpPortsInUse: udpPorts(listeners),
    ipv4Routes: parseIpv4Routes(ok(sections, "routes")),
    firewall: {
      ufw,
      ufwRules: parseUfwAdded(text("ufw-added")),
      ufwDefaults: parseUfwDefaults(ok(sections, "ufw-defaults")),
      ufwIpv6: parseUfwIpv6(ok(sections, "ufw-defaults")),
      foreign: foreignFirewalls({
        units,
        ufwActive: ufw === "active",
        iptables: ok(sections, "iptables"),
        ip6tables: ok(sections, "ip6tables"),
        nft: ok(sections, "nft"),
      }),
    },
    docker: {
      kind,
      version,
      running: units.get("docker") === "active",
      composePlugin:
        packages.has("docker-compose-plugin") || section(sections, "docker-compose").exit === 0,
      buildxPlugin:
        packages.has("docker-buildx-plugin") || section(sections, "docker-buildx").exit === 0,
      conflicting: CONFLICTING_PACKAGES.filter((name) => packages.has(name)),
      // grep -l exits 2 when one of the files is missing, even with matches.
      sources: linesOf(text("docker-sources")),
      daemonFlags: dockerdFlags(ok(sections, "docker-exec")),
      swarm: ok(sections, "docker-swarm").trim() === "active",
      ...(swarmStacks.length === 0 ? {} : { swarmStacks }),
      ...(swarmStacksCheckFailed ? { swarmStacksCheckFailed: true as const } : {}),
    },
    containers,
    volumeProjects,
    directoryLogins,
    dpkgInterrupted: linesOf(ok(sections, "dpkg-interrupted")).length > 0,
    loginUsers: parseUsers(text("users")),
    deployUser:
      deploy.exit === 0
        ? {
            groups: linesOf(deploy.text).flatMap((line) => line.split(/\s+/)),
            keys: deployKeys.filter(
              (line) =>
                !checkLine.test(line) &&
                !oldCheckLine.test(line) &&
                !previewLine.test(line) &&
                !copyControlLine.test(line) &&
                !unlockLine.test(line),
            ),
            checkKeys: checkRepositories(checkLine),
            ...(standbyCheckKeys.length === 0 ? {} : { standbyCheckKeys }),
            previewKeys: deployKeys.filter((line) => previewLine.test(line)),
            copyControlKeys: deployKeys.filter((line) => copyControlLine.test(line)),
          }
        : null,
    packages: {
      ufw: packages.has("ufw"),
      unattendedUpgrades: packages.has("unattended-upgrades"),
      curl: packages.has("curl"),
      fail2ban: packages.has("fail2ban"),
      jq: packages.has("jq"),
    },
    autoUpgrades: parseAptPeriodic(text("apt-periodic")),
    autoUpgradesService: text("upgrades-enabled").trim() === "enabled",
    dockerDaemonJson: daemonJson(section(sections, "docker-daemon")),
    fail2ban: {
      active: units.get("fail2ban") === "active",
      jail: section(sections, "fail2ban-jail").exit === 0 ? text("fail2ban-jail") : null,
      sshdJail: section(sections, "fail2ban-sshd").exit === 0,
    },
    ready: section(sections, "ready").exit === 0,
    dirs: parseDirs(text("dirs")),
    runtimeFiles: parseRuntimeFiles(text("runtime-files")),
    sysctl: parseSysctl(text("sysctl")),
    ipv6: {
      route: linesOf(text("ipv6")).includes("route"),
      forwarding: linesOf(text("ipv6")).includes("forwarding"),
      approved: linesOf(text("ipv6")).includes("approved"),
    },
    apps: parseAppRecords(text("apps")),
    record: recordValue ?? null,
    recordDamaged: record.exit === 0 && recordValue === undefined,
    pendingUndo: {
      sshd: pending.get("sshd") === "active",
      ufw: pending.get("ufw") === "active",
      sshFirewall: pending.get("ssh-firewall") === "active",
    },
    tunnels: [...addons.keys()]
      .filter((name) => name.startsWith("tunnel:"))
      .map((name) => name.slice("tunnel:".length))
      .filter((app) => AppNameSchema.safeParse(app).success)
      .sort()
      .map((app) => ({ app, ...addon(`tunnel:${app}`, tunnelProject(app)) })),
    portainer: addon("portainer", PORTAINER_PROJECT),
    addons: {
      beszel: addon("beszel", ADDON_PROJECTS.beszel),
      alloy: addon("alloy", ADDON_PROJECTS.alloy),
      monitoring: addon("monitoring", ADDON_PROJECTS.monitoring),
    },
    ...(monitoring.stack || stackContainers.length > 0
      ? {
          monitoring: {
            containers: stackContainers,
            files: monitoring.files,
            credential: monitoring.credential,
          },
        }
      : {}),
    ...(monitoring.alloy === undefined ? {} : { alloy: monitoring.alloy }),
    runners: allRunners(sections),
    previews: parsePreviews(text("previews")),
    snapshotSchedules: parseAppNames(text("snapshot-schedules")),
    snapshotDirs: parseAppNames(text("snapshot-dirs")),
    gameData: parseGameData(text("game-data")),
    drills: parseDrills(text("drills")),
    webFilter: {
      ...dockerFirewall({
        daemonJson: section(sections, "docker-daemon"),
        execStart: ok(sections, "docker-exec"),
        info: ok(sections, "docker-firewall"),
      }),
      ...webFilterFiles(text("web-filter")),
      rules4: {
        chain: parseWebFilterChain(ok(sections, "iptables")),
        dockerUser: parseDockerUserChain(ok(sections, "iptables")),
      },
    },
    sshClient: parseSshConnection(ok(sections, "ssh-connection")),
    sshFirewall: parseSshFirewall(text("ssh-firewall")),
    board: parseBoard(section(sections, "board")),
    storage: parseStorage(text("storage")),
    power: parsePower(text("power")),
    dnsUpdaters: parseDnsUpdaters(text("dns-updaters")),
    dnsUpdaterFiles: parseDnsUpdaterFiles(text("dns-updater-files")),
    uptimeReport: parseUptimeReport(text("uptime-report")),
    ...(() => {
      const cl = parseCrashLoopFacts(text("crash-loop"));
      const hasAny =
        cl.version !== null ||
        cl.script !== null ||
        cl.bundle !== null ||
        cl.service !== null ||
        cl.timer !== null ||
        cl.instances.length > 0;
      return hasAny ? { crashLoop: cl } : {};
    })(),
    ...(() => {
      const tuning = parseTuning(text("tuning"));
      return tuning === undefined ? {} : { tuning };
    })(),
    ...(() => {
      const as = parseAutoscaleFacts(text("autoscale"));
      const hasAny =
        as.version !== null ||
        as.script !== null ||
        as.bundle !== null ||
        as.service !== null ||
        as.timer !== null ||
        as.pool !== undefined ||
        as.instances.length > 0;
      return hasAny ? { autoscale: as } : {};
    })(),
    ...(Object.keys(parseGameAgentBounds(text("game-agent-bounds"))).length > 0
      ? { gameAgentBounds: parseGameAgentBounds(text("game-agent-bounds")) }
      : {}),
    ...(nativeGameAgents.length > 0 ? { nativeGameAgents } : {}),
    ...(linuxGsm.length > 0 ? { linuxGsm } : {}),
    ...(linuxGsmUsers.length > 0 ? { linuxGsmUsers } : {}),
    ...(parseCopyControl(text("copy-control")) !== undefined
      ? { copyControl: parseCopyControl(text("copy-control")) }
      : {}),
    ...(parseTailscaleInspect(text("tailscale")) !== undefined
      ? { tailscale: parseTailscaleInspect(text("tailscale")) }
      : {}),
  };
  const parsed = HostFactsSchema.safeParse(facts);
  if (!parsed.success) {
    throw new OpsCrewError("INTERNAL", "OpsCrew could not make sense of the server's answers.", {
      hint: "Run the command again; if it keeps failing, report it with the server's OS version.",
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/**
 * Inspects the server with fixed, read-only commands (as root, through `sudo -n` when the login
 * is not root). Never changes the server. When the login cannot become root that way (`docker`
 * included: inspection never runs through Docker) the facts are partial and `privilege` says
 * why; `planHost` then refuses with a plain finding. The private networks' state (`network`) is
 * read as root the way the apply becomes root: as root, through `sudo -n`, or through Docker
 * when `options.rootImage` (the `docker` privilege's image, as `ApplyOptions.rootImage`) is
 * given, which then reads ufw's rules (`firewall.ufwRules`) and the apps' records (`apps`, the
 * second apps' on a server OpsCrew created: none without `/etc/opscrew/apps`) too.
 */
export async function inspectHost(
  remote: RemoteExec,
  options: { rootImage?: string } = {},
): Promise<HostFacts> {
  const privilege = await probePrivilege(remote);
  const script = inspectScript();
  const command =
    privilege === "root" || privilege === "sudo" ? asRoot(privilege, script) : asLogin(script);
  const result = await run(remote, { command }, 180_000);
  if (!result.stdout.includes(SECTION_MARK)) {
    // SSH's own exit code: the connection failed, so the login's shell is not the cause.
    if (result.exitCode === 255) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        "OpsCrew could not reach the server over SSH to read its state.",
        { hint: "Check that the server is reachable over SSH with your key, then try again." },
      );
    }
    throw new OpsCrewError("COMMAND_FAILED", "OpsCrew could not read the server's state.", {
      hint: "Check that the login has a POSIX shell (sh, bash or zsh) and try again.",
    });
  }
  const facts = factsFromOutput(result.stdout, privilege);
  if (
    privilege === "sudo-password" ||
    privilege === "none" ||
    (privilege === "docker" && options.rootImage === undefined)
  ) {
    return facts;
  }
  // The private networks, read as root the way the apply becomes root.
  const docker = privilege === "docker";
  const call = rootCall(
    privilege,
    networkInspectScript({ apps: docker }),
    undefined,
    options.rootImage,
  );
  const read = await run(remote, call, ROOT_IMAGE_TIMEOUT_MS);
  if (!read.stdout.includes(SECTION_MARK)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not read the private network's state on the server.",
      {
        hint: "Check that the server is reachable, and that Docker runs on it when OpsCrew becomes root through Docker, then try again.",
      },
    );
  }
  const sections = splitSections(read.stdout);
  const network = parseNetworkState(section(sections, "network").text);
  // Through Docker, ufw's rules, the apps' records and the uptime report are read only here: the
  // other facts are read as the login.
  if (!docker) return { ...facts, network };
  const ufwRules = parseUfwAdded(section(sections, "ufw-added").text);
  const apps = parseAppRecords(section(sections, "apps").text);
  const uptimeReport = parseUptimeReport(section(sections, "uptime-report").text);
  const gameAgentBounds = parseGameAgentBounds(section(sections, "game-agent-bounds").text);
  return {
    ...facts,
    network,
    firewall: { ...facts.firewall, ufwRules },
    apps,
    uptimeReport,
    ...(Object.keys(gameAgentBounds).length > 0 ? { gameAgentBounds } : {}),
  };
}

/** Parses `COPY_CONTROL_SNIPPET` output into `HostFacts["copyControl"]`, or undefined when absent. */
function parseCopyControl(text: string): HostFacts["copyControl"] {
  let script: { mode: string; owner: string; sha256: string } | null = null;
  let version: number | null = null;
  for (const line of linesOf(text)) {
    const parts = line.split(" ");
    if (parts[0] === "script" && parts.length === 4) {
      const mode = parts[1] ?? "";
      const owner = parts[2] ?? "";
      const sha256 = parts[3] ?? "";
      if (/^[0-7]{3,4}$/.test(mode) && owner !== "" && /^[0-9a-f]{64}$/.test(sha256)) {
        script = { mode, owner, sha256 };
      }
    } else if (parts[0] === "version" && parts.length === 2) {
      const parsed = Number.parseInt(parts[1] ?? "", 10);
      if (Number.isInteger(parsed) && parsed > 0 && String(parsed) === parts[1]) {
        version = parsed;
      }
    }
  }
  return script === null && version === null ? undefined : { version, script };
}

/** Parses `<app> <sha256>` lines from `GAME_AGENT_BOUNDS_SNIPPET`. */
function parseGameAgentBounds(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of linesOf(text)) {
    const [app, sha] = line.split(" ");
    if (
      app !== undefined &&
      sha !== undefined &&
      AppNameSchema.safeParse(app).success &&
      /^[0-9a-f]{64}$/.test(sha)
    ) {
      out[app] = sha;
    }
  }
  return out;
}

/**
 * Reads the apps' GitHub Actions runners, the server's architecture, whether its first boot
 * prepared what a runner needs from root, and the apps' scheduled restore drills, as the login
 * itself with no root: the deploy user on a
 * server OpsCrew created (Hetzner, DigitalOcean), for `planRunner`. Read-only.
 */
export async function inspectRunners(remote: RemoteExec): Promise<RunnerFacts> {
  const result = await run(remote, { command: asLogin(inspectRunnersScript()) }, 120_000);
  if (!result.stdout.includes(SECTION_MARK)) {
    throw new OpsCrewError("COMMAND_FAILED", "OpsCrew could not read the runner on the server.", {
      hint: "Check that the server is reachable over SSH as deploy, then try again.",
    });
  }
  const sections = splitSections(result.stdout);
  const parsed = RunnerFactsSchema.safeParse({
    arch: ok(sections, "dpkg-arch").trim(),
    runners: allRunners(sections),
    drills: parseDrills(section(sections, "drills").text),
    ...missingGpg(sections),
    prepared: section(sections, "runners-prepared").exit === 0,
  });
  if (!parsed.success) {
    throw new OpsCrewError("INTERNAL", "OpsCrew could not make sense of the server's answers.", {
      hint: "Run the command again; if it keeps failing, report it with the server's OS version.",
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/**
 * Whether the `grant` step for `input` is in place on the server now (for `planGrant`'s
 * `inPlace`): the step's own read-only check, which reads the login's state through
 * `docker compose -p <app> exec` as the deploy user, root the way `privilege` says (`rootImage` is
 * the `docker` privilege's image). False when the login cannot become root or the state could not
 * be read (the service is not running): the step is then planned as a change. Throws
 * COMMAND_FAILED when the server cannot be reached.
 */
export async function readGrant(
  remote: RemoteExec,
  input: { app: string; grant: GrantParams },
  privilege: HostFacts["privilege"],
  rootImage?: string,
): Promise<boolean> {
  if (privilege === "sudo-password" || privilege === "none") return false;
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: input.app,
    steps: [],
    findings: [],
  };
  const step: HostStep = {
    id: "grant",
    title: "",
    state: "change",
    scope: "app",
    params: { ...GrantParamsSchema.parse(input.grant) },
  };
  const result = await readAsRoot(
    remote,
    privilege,
    rootImage,
    asDeployUser(stepScripts(plan, step).check),
    "OpsCrew could not read the database's logins on the server.",
  );
  return result.exitCode === 0 && /^state=in-place$/m.test(result.stdout);
}

/**
 * Reads the uptime report on the server (feature 046) as root, the way the apply becomes root:
 * as root, through `sudo -n`, or through Docker with `options.rootImage` (the `docker` privilege's
 * image, as `ApplyOptions.rootImage`), on a server the user owns and on one OpsCrew created alike.
 * Read-only; for `planUptimeReport`. Refuses plainly when the login cannot become root.
 */
export async function inspectUptimeReport(
  remote: RemoteExec,
  options: { rootImage?: string } = {},
): Promise<UptimeReportFacts> {
  const privilege = await probePrivilege(remote);
  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew cannot become root on this server, so it cannot read or set up the uptime report there.",
      { hint: "Give the login passwordless sudo, then run the command again." },
    );
  }
  const result = await readAsRoot(
    remote,
    privilege,
    options.rootImage,
    buildScript("uptime-report.inspect", {}, UPTIME_REPORT_SNIPPET, { tolerant: true }),
    "OpsCrew could not read the uptime report on the server.",
  );
  if (result.exitCode !== 0) {
    throw readFailure(
      result,
      "OpsCrew could not read the uptime report on the server.",
      "Check that the server is reachable, then try again.",
    );
  }
  return parseUptimeReport(result.stdout);
}

/**
 * The `data-volume` inspection of the storage folder `$DIR` (read-only): whether it is a mount
 * point, its marker's first line, its size and use (`df`), and, when mounted, the size of its disk
 * and of an ext4 file system on it.
 */
const DATA_VOLUME_SNIPPET = `if mountpoint -q "$DIR"; then echo mounted=yes; else echo mounted=no; fi
if [ -f "$DIR/${DATA_VOLUME_MARKER_FILE}" ]; then printf 'marker=%s\\n' "$(head -c 256 "$DIR/${DATA_VOLUME_MARKER_FILE}" | head -n 1)"; fi
df -P -B1 "$DIR" 2>/dev/null | awk 'NR == 2 { print "size=" $2; print "used=" $3 }'
if mountpoint -q "$DIR" && src=$(findmnt -nvo SOURCE --mountpoint "$DIR"); then
  printf 'disk=%s\\n' "$(lsblk -bdnro SIZE "$src" 2>/dev/null)"
  dumpe2fs -h "$src" 2>/dev/null | awk -F: '/^Block count:/ { c = $2 } /^Block size:/ { s = $2 } END { if (c > 0 && s > 0) printf "filesystem=%.0f\\n", c * s }'
fi`;

/** The read-only script {@link inspectDataVolume} runs for the storage folder `dir`. */
export function dataVolumeInspectScript(dir: string): string {
  return buildScript("data-volume.inspect", { DIR: dir }, DATA_VOLUME_SNIPPET, { tolerant: true });
}

/**
 * Reads the storage folder `dir` (`/srv/storage`, or the user's `dir` on a server the user owns)
 * as root, the way the apply becomes root (`options.rootImage`: the `docker` privilege's image):
 * mounted or not, the marker, size and use, and the disk's and file system's sizes. Read-only; for
 * `planDataVolume`, drift and status. Refuses plainly when the login cannot become root.
 */
export async function inspectDataVolume(
  remote: RemoteExec,
  dir: string,
  options: { rootImage?: string } = {},
): Promise<DataVolumeFacts> {
  const privilege = await probePrivilege(remote);
  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew cannot become root on this server, so it cannot read or set up the storage folder there.",
      { hint: "Give the login passwordless sudo, then run the command again." },
    );
  }
  const result = await readAsRoot(
    remote,
    privilege,
    options.rootImage,
    dataVolumeInspectScript(dir),
    "OpsCrew could not read the storage folder on the server.",
  );
  if (result.exitCode !== 0) {
    throw readFailure(
      result,
      "OpsCrew could not read the storage folder on the server.",
      "Check that the server is reachable, then try again.",
    );
  }
  return parseDataVolume(result.stdout);
}

/**
 * Reads an encrypted environment's LUKS2 container, mount, marker, systemd unit state, disk use,
 * last five unlock log lines, and active swap devices as root (read-only; feature 081, T8104).
 */
export async function inspectDataCrypt(
  remote: RemoteExec,
  app: string,
  options: {
    rootImage?: string;
    expected?: { backing: "file" | "volume"; target: string };
  } = {},
): Promise<CryptFacts> {
  const privilege = await probePrivilege(remote);
  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew cannot become root on this server, so it cannot read or set up data encryption there.",
      { hint: "Give the login passwordless sudo, then run the command again." },
    );
  }
  const result = await readAsRoot(
    remote,
    privilege,
    options.rootImage,
    cryptInspectScript(app, options.expected),
    "OpsCrew could not read the encrypted data container on the server.",
  );
  if (result.exitCode !== 0) {
    throw readFailure(
      result,
      "OpsCrew could not read the encrypted data container on the server.",
      "Check that the server is reachable, then try again.",
    );
  }
  return parseCryptFacts(result.stdout);
}

/**
 * Reads active swap devices on the server as root without inspecting any specific app
 * (feature 081, own-server design swap check).
 */
export async function inspectSwap(
  remote: RemoteExec,
  options: { rootImage?: string } = {},
): Promise<SwapDeviceFact[]> {
  const privilege = await probePrivilege(remote);
  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew cannot become root on this server, so it cannot inspect active swap there.",
      { hint: "Give the login passwordless sudo, then run the command again." },
    );
  }
  const result = await readAsRoot(
    remote,
    privilege,
    options.rootImage,
    swapInspectScript(),
    "OpsCrew could not read the server's active swap devices.",
  );
  if (result.exitCode !== 0) {
    throw readFailure(
      result,
      "OpsCrew could not read the server's active swap devices.",
      "Check that the server is reachable, then try again.",
    );
  }
  return parseSwapFacts(result.stdout);
}

/**
 * The `storage` inspection (read-only): the app OpsCrew's record names, whether the SFTP user and
 * the edge's folder are there, the group's gid or the highest free system gid (between
 * `SYS_GID_MIN` and `SYS_GID_MAX` of `/etc/login.defs`, 100 and 999 when unset), the deploy user's
 * ids, and sshd's AllowUsers and AllowGroups patterns. It stops when `sshd -T` fails.
 */
const STORAGE_SERVER_SNIPPET = `printf 'owner=%s\\n' "$(head -c 256 "$OWNER_FILE" 2>/dev/null | head -n 1)"
if getent passwd "$USER_NAME" >/dev/null 2>&1; then echo user=true; else echo user=false; fi
if [ -e "$EDGE" ] || [ -L "$EDGE" ]; then echo edge=true; else echo edge=false; fi
gid=$(getent group "$GROUP" 2>/dev/null | cut -d: -f3)
if [ -n "$gid" ]; then
  echo "group=$gid existing"
else
  min=$(awk '$1 == "SYS_GID_MIN" { print $2 }' /etc/login.defs 2>/dev/null)
  max=$(awk '$1 == "SYS_GID_MAX" { print $2 }' /etc/login.defs 2>/dev/null)
  case "$min" in ''|*[!0-9]*) min=100 ;; esac
  case "$max" in ''|*[!0-9]*) max=999 ;; esac
  used=$(getent group | cut -d: -f3)
  g=$max
  while [ "$g" -ge "$min" ]; do
    if ! printf '%s\\n' "$used" | grep -qx "$g"; then echo "group=$g free"; break; fi
    g=$((g - 1))
  done
fi
if id -u "$DEPLOY" >/dev/null 2>&1; then echo "deploy=$(id -u "$DEPLOY"):$(id -g "$DEPLOY")"; fi
eff=$(sshd -T 2>/dev/null) || { echo 'opscrew: sshd -T could not read the SSH settings on the server.' >&2; exit 3; }
printf '%s\\n' "$eff" | sed -n -e 's/^allowusers /allowusers=/p' -e 's/^allowgroups /allowgroups=/p'`;

/** The read-only script {@link inspectStorageServer} runs. */
export function storageServerInspectScript(): string {
  return buildScript(
    "storage.inspect",
    {
      OWNER_FILE: STORAGE_OWNER_FILE,
      USER_NAME: STORAGE_SFTP_USER,
      EDGE: STORAGE_EDGE_DIR,
      GROUP: STORAGE_GROUP,
      DEPLOY: "deploy",
    },
    STORAGE_SERVER_SNIPPET,
    { tolerant: true },
  );
}

/**
 * Reads a storage server as root, the way the apply becomes root (`options.rootImage`: the
 * `docker` privilege's image), for `planStorage`: whose storage server it is, the SFTP user, the
 * edge's folder, the group's gid (or a free one), the deploy user's ids, which the storage edge is
 * rendered with, and sshd's AllowUsers and AllowGroups. Read-only. Refuses plainly when the login
 * cannot become root.
 */
export async function inspectStorageServer(
  remote: RemoteExec,
  options: { rootImage?: string } = {},
): Promise<StorageFacts> {
  const privilege = await probePrivilege(remote);
  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew cannot become root on this server, so it cannot read or set up the storage server there.",
      { hint: "Give the login passwordless sudo, then run the command again." },
    );
  }
  const result = await readAsRoot(
    remote,
    privilege,
    options.rootImage,
    storageServerInspectScript(),
    "OpsCrew could not read the storage server's settings.",
  );
  if (result.exitCode !== 0) {
    throw readFailure(
      result,
      "OpsCrew could not read the storage server's settings.",
      "Check that the server is reachable, then try again.",
    );
  }
  return parseStorageServer(result.stdout);
}
