import { POSTGRES_SESSION, sha256Hex } from "@opscrew/core";
import { z } from "zod";

/** The parent of each app's folder: its Compose project and env files (see {@link appDirs}). */
export const APPS_DIR = "/srv/apps";
/** The parent of each app's data folder. */
export const DATA_DIR = "/srv/data";
/** The shared edge every app on the server sits behind (Caddy and kamal-proxy). */
export const EDGE_DIR = "/srv/edge";
/**
 * The edge's Compose project, and the network every app's web service joins. No app may use the
 * name.
 */
export const EDGE_PROJECT = "opscrew-edge";
/**
 * Dedicated fixed-subnet Docker bridge network joined ONLY by the front edge proxy (Caddy, nginx,
 * or OpenLiteSpeed) when a native LinuxGSM game serves a public admin page (feature 120 wave 2,
 * B2). Matches `EDGE_HOST_NETWORK` / `EDGE_HOST_SUBNET` / `EDGE_HOST_GATEWAY` in `@opscrew/iac-templates`.
 */
export const EDGE_HOST_NETWORK = "opscrew-edge-host";
export const EDGE_HOST_SUBNET = "172.30.254.0/28";
export const EDGE_HOST_GATEWAY = "172.30.254.1";

/**
 * Reloads the edge's Caddy through its admin API, run in its container (`CADDY_RELOAD` in
 * `@opscrew/iac-templates`, where the reason is): `caddy reload` started a second Caddy in the
 * container's memory limit, and the kernel could kill the running one.
 */
export const CADDY_RELOAD =
  "curl -sS --fail-with-body -H Content-Type:text/caddyfile --data-binary @/etc/caddy/Caddyfile http://127.0.0.1:2019/load";

/**
 * {@link CADDY_RELOAD} after a certificate's files were replaced. Caddy skips a configuration that
 * didn't change and keeps the old certificate in memory; this makes it load the same one again.
 */
export const CADDY_FORCED_RELOAD = `${CADDY_RELOAD} -H Cache-Control:must-revalidate`;

/**
 * The parent of each app's GitHub Actions runner, deploy's (0750): made at first boot on the
 * servers OpsCrew creates, and by the runner step's root part on a server the user owns.
 */
export const RUNNERS_DIR = "/srv/runners";

/**
 * The folder of an app's GitHub Actions runner, owned by deploy (0750), which runs it. The host
 * plan's app already names the environment (`<app>-<env>` for every environment but prod).
 */
export function runnerDir(app: string): string {
  return `${RUNNERS_DIR}/${app}`;
}

/** The systemd user unit (deploy's, in `~/.config/systemd/user`) that runs an app's runner. */
export function runnerUnit(app: string): string {
  return `opscrew-runner-${app}.service`;
}

/** The Git platforms other than GitHub whose runner OpsCrew installs (step `platform-runner`). */
export const PLATFORM_RUNNER_IDS = ["gitlab", "forgejo", "gitea"] as const;

/**
 * OpsCrew's file in the folder of such a runner: `platform` and `url` from the install's start,
 * `version`, `label` and `id` once it registered. No secret.
 */
export const PLATFORM_RUNNER_FILE = ".opscrew-platform-runner";

/** The folders the apps share, which the `runtime-dirs` step creates for the deploy user. */
export const SHARED_DIRS = [EDGE_DIR, APPS_DIR, DATA_DIR] as const;

/** An app's own folders: `/srv/apps/<app>` (Compose project, env files) and `/srv/data/<app>`. */
export function appDirs(app: string): { app: string; data: string } {
  return { app: `${APPS_DIR}/${app}`, data: `${DATA_DIR}/${app}` };
}

/**
 * Runtime files OpsCrew renders into the repository and the deploy workflow copies to the server
 * unchanged: the app's Compose file in its folder, and its site on the shared edge (`site`, see
 * {@link runtimeFilePath}). Inspection reads their SHA-256 (never their content).
 */
export const HASHED_RUNTIME_FILES = ["compose.yaml", "site"] as const;

/**
 * Files the deploy workflow writes in every app's folder from secrets or from the deploy itself
 * (`app.env`: the app's secrets; `app.env.previous`: the ones the last upload replaced, which a
 * rollback puts back; `.env`: the running image; `agent.env`: the address and token of OpsCrew's
 * agent on the server, when it is on). Inspection reads only whether they exist, their owner and
 * their mode: never their content and never a checksum, since OpsCrew cannot render the same bytes
 * without the secrets.
 */
export const SECRET_RUNTIME_FILES = [".env", "app.env", "app.env.previous", "agent.env"] as const;

/** The runtime files inspection always reports for each app, `absent` when missing. */
export const RUNTIME_FILE_NAMES = [...HASHED_RUNTIME_FILES, ...SECRET_RUNTIME_FILES] as const;

/**
 * A runtime file inspection reports: one of {@link RUNTIME_FILE_NAMES}, or the env file of one of
 * the app's services with secrets (`<service>.env`, which the deploy workflow writes, `db.env`
 * for Postgres), reported when it is there, by presence, owner and mode only.
 */
export type RuntimeFileName = (typeof RUNTIME_FILE_NAMES)[number] | `${string}.env`;

/** The kernel settings a host plan may raise for the apps' services (each a minimum). */
export const HOST_SYSCTL_KEYS = ["vm.max_map_count"] as const;
/** OpsCrew's file of those settings, which keeps them after a restart. */
export const SYSCTL_FILE = "/etc/sysctl.d/90-opscrew.conf";

/** Where an app's runtime file is: its site on the shared edge, the others in the app's folder. */
export function runtimeFilePath(app: string, name: RuntimeFileName): string {
  return name === "site" ? `${EDGE_DIR}/sites/${app}.caddy` : `${appDirs(app).app}/${name}`;
}

/** Where OpsCrew keeps its records and backups on the server (root only). */
export const OPSCREW_DIR = "/etc/opscrew";
/** What OpsCrew changed on the server, the values it replaced, and the apps on it. */
export const RECORD_PATH = `${OPSCREW_DIR}/host.json`;
/** Each app's record: `<APP_RECORDS_DIR>/<app>.json`. */
export const APP_RECORDS_DIR = `${OPSCREW_DIR}/apps`;
/** The dead-man switch's undo scripts, saved state, locks and marks. */
export const DEAD_MAN_DIR = `${OPSCREW_DIR}/deadman`;
/** Files OpsCrew replaced, kept for `opscrew destroy --undo-host`. */
export const BACKUP_DIR = `${OPSCREW_DIR}/backup`;

/** OpsCrew's sshd drop-in, and the user's own file of that name from before OpsCrew. */
export const SSHD_DROP_IN = "/etc/ssh/sshd_config.d/10-opscrew.conf";
export const SSHD_BACKUP = `${BACKUP_DIR}/10-opscrew.conf`;

/** OpsCrew's apt settings for automatic security updates. */
export const AUTO_UPGRADES_FILE = "/etc/apt/apt.conf.d/21opscrew-auto-upgrades";

/** Where package steps write apt's output (root only; no secrets ever reach apt). */
export const APT_LOG = "/var/log/opscrew/apt.log";

/** Docker Engine 28.0.0 keeps ports published on 127.0.0.1 unreachable from the local network. */
export const MIN_DOCKER_MAJOR = 28;

/**
 * Docker Engine 29.4.2 stops 32-bit programs in containers, SteamCMD among them, from using the
 * network; 29.4.3 is the first version that doesn't, and closes CVE-2026-31431 as 29.4.2 does (#653).
 */
export const DOCKER_WITHOUT_32BIT = "29.4.2";
export const DOCKER_32BIT_FIXED = "29.4.3";

/** Packages OpsCrew installs from Docker's apt repository. */
export const DOCKER_PACKAGES =
  "docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin";

/**
 * OpsCrew's Docker daemon settings, the same as on servers it creates (cloud-init): log rotation,
 * no-new-privileges and live-restore. Written only when the server has no daemon.json.
 */
export const DOCKER_DAEMON_JSON_PATH = "/etc/docker/daemon.json";
export const DOCKER_DAEMON_JSON = `{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" },
  "no-new-privileges": true,
  "live-restore": true
}
`;

/** OpsCrew's fail2ban jail for SSH (journald backend: Debian 12+ has no /var/log/auth.log). */
export const FAIL2BAN_JAIL_PATH = "/etc/fail2ban/jail.d/opscrew.local";

/** The jail file for the given SSH ports. */
export function fail2banJail(ports: readonly number[]): string {
  return [
    "# Managed by OpsCrew: brute-force protection for SSH.",
    "[sshd]",
    "enabled = true",
    `port = ${ports.join(",")}`,
    "backend = systemd",
    "maxretry = 5",
    "bantime = 1h",
    "",
  ].join("\n");
}

/** Set once the host setup finished (the same flag cloud-init sets; `opscrew secure` reads it). */
export const READY_FLAG = "/var/lib/opscrew-ready";

/** Root-owned directory for OpsCrew's add-on Compose projects on servers the user owns. */
export const ADDONS_ROOT = "/srv/opscrew";

/** The parent of each app's Cloudflare Tunnel connector on a server the user owns. */
export const TUNNELS_DIR = `${ADDONS_ROOT}/cloudflared`;

/**
 * The folder of an app's Cloudflare Tunnel connector on a server the user owns: its Compose file,
 * its token in `tunnel.env` (root only) and its tunnel's id in `tunnel.id`.
 */
export function tunnelDir(app: string): string {
  return `${TUNNELS_DIR}/${app}`;
}

/**
 * The folder of the connector of the Cloudflare account an app moves to, run beside its current
 * one on a server the user owns: under a parent of its own, so no app's name can reach it.
 */
export function nextTunnelDir(app: string): string {
  return `${TUNNELS_DIR}-next/${app}`;
}

/** The Compose project of an app's Cloudflare Tunnel connector, on every server. */
export function tunnelProject(app: string): string {
  return `${app}-tunnel`;
}

/** In tunnel mode the shared edge's Caddy publishes only this port on 127.0.0.1. */
export const TUNNEL_APP_PORT = 18080;

/** Portainer CE: its own Compose project; on servers the user owns it lives under /srv/opscrew. */
export const PORTAINER_DIR = `${ADDONS_ROOT}/portainer`;
export const PORTAINER_PROJECT = "opscrew-portainer";
export const PORTAINER_REPOSITORY = "portainer/portainer-ce";

/** Portainer listens only on the server itself. */
export const PORTAINER_PORT = 9443;

/** The TCP port Beszel's monitoring agent listens on, on every server with Beszel. */
export const BESZEL_AGENT_PORT = 45876;

/** The TCP port of Grafana Alloy's HTTP server, on every server with Alloy. */
export const ALLOY_HTTP_PORT = 12345;

/**
 * OpsCrew's monitoring add-ons, each one per server: Beszel and Grafana Alloy (feature 017), and
 * the self-hosted monitoring stack (feature 020).
 */
export const ADDON_KINDS = ["beszel", "alloy", "monitoring"] as const;
export type AddonKind = (typeof ADDON_KINDS)[number];

/** Compose project name for the self-hosted Headscale coordinator add-on (feature 056 PR 2). */
export const HEADSCALE_HOST_PROJECT = "opscrew-headscale";

/** The parent of the add-ons' folders on a server the user owns (root's, 0700). */
export const ADDONS_DIR = `${ADDONS_ROOT}/addons`;
/** The parent of the add-ons' folders on a server OpsCrew created (the deploy user's). */
export const CLOUD_ADDONS_DIR = "/home/deploy/opscrew/addons";

/**
 * An add-on's folder: its Compose file and configuration as `renderAddon` renders them, its
 * secret files and its data, all the deploy user's (the add-on's containers run as that user;
 * the monitoring stack's run as their images' own users, and its Grafana password file is root's).
 * `runAs: "root"` is a server the user owns, `"login"` one OpsCrew created.
 */
export function addonDir(kind: AddonKind, runAs: "root" | "login"): string {
  return `${runAs === "root" ? ADDONS_DIR : CLOUD_ADDONS_DIR}/${kind}`;
}

/**
 * Each add-on's names: as users know it (`name`, in refusals), what runs on the server (`runs`, in
 * plan titles and step messages) and its `opscrew addon` name (`command`).
 */
export const ADDON_NAMES: Readonly<
  Record<AddonKind, { name: string; runs: string; command: string }>
> = {
  beszel: { name: "Beszel", runs: "Beszel", command: "beszel" },
  alloy: { name: "Grafana Cloud (Grafana Alloy)", runs: "Grafana Alloy", command: "grafana-cloud" },
  monitoring: {
    name: "OpsCrew's monitoring",
    runs: "the monitoring stack",
    command: "monitoring",
  },
};

/** Each add-on's Compose project, on every server. */
export const ADDON_PROJECTS: Readonly<Record<AddonKind, string>> = {
  beszel: "opscrew-beszel",
  alloy: "opscrew-alloy",
  monitoring: "opscrew-monitoring",
};

/**
 * Grafana's admin password in the monitoring stack's folder: root's, `0640`, read by Grafana
 * (user 472, group 0) through its group. Not `…password`: the redactor would take the Compose
 * file's mount line for a labelled secret.
 */
export const GRAFANA_ADMIN_CREDENTIAL = "grafana_admin_credential";

/**
 * The whole Postgres data source of the monitoring login, beside Alloy's Compose file, the deploy
 * user's `0600` (Alloy runs as that user).
 */
export const POSTGRES_MONITOR_CREDENTIAL = "postgres_monitor_credential";

/** Fixed Postgres role name used by Grafana Alloy to read pg_stat_* metrics (`LOGIN` + `pg_monitor`). */
export const MONITOR_LOGIN = "opscrew_monitor";

/**
 * Alloy's secret files, which inspection never hashes: Grafana Cloud's token, then the monitoring
 * login's data source.
 */
export const ALLOY_SECRET_FILES = [
  "grafana_cloud_credential",
  POSTGRES_MONITOR_CREDENTIAL,
] as const;

/** Where an Alloy sends: Grafana Cloud, the self-hosted monitoring stack, or both. */
export const ALLOY_DESTINATIONS = ["grafanaCloud", "monitoring"] as const;
export type AlloyDestination = (typeof ALLOY_DESTINATIONS)[number];

/** The file in Alloy's folder that names its destinations (not secret; inspection reads it). */
export const ALLOY_DESTINATIONS_FILE = ".opscrew-destinations";

/**
 * The file in Alloy's folder that names the Postgres host its monitoring login's data source
 * reaches (not secret; inspection reads it instead of the data source).
 */
export const ALLOY_POSTGRES_HOST_FILE = ".opscrew-postgres-host";

/** Shared multi-app Alloy (feature 072): version stamp for shared files (`00-server.alloy`, `Caddyfile`). */
export const ALLOY_SHARED_VERSION_FILE = ".opscrew-shared-version";
/** Shared multi-app Alloy config folder (`00-server.alloy` + `app-<app>.alloy`). */
export const ALLOY_CONF_DIR = "conf.d";
/** Shared multi-app Alloy per-app state and secret folder (`apps/<app>/...`). */
export const ALLOY_APPS_DIR = "apps";
/** Per-app plain needs file (`apps/<app>/needs.env`) used to assemble shared `compose.yaml`. */
export const ALLOY_NEEDS_FILE = "needs.env";
/** Shared server-level Alloy config filename inside `conf.d/`. */
export const ALLOY_SERVER_CONFIG = "00-server.alloy";
/** Shared hardened Compose template file placed beside `compose.yaml` in shared Alloy mode. */
export const ALLOY_COMPOSE_TEMPLATE_FILE = "compose.yaml.tmpl";

/** The text in Beszel's rendered `config.yml` that the host step replaces with the agent token. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder is literal text.
export const BESZEL_TOKEN_PLACEHOLDER = "${BESZEL_TOKEN}";

/** The app's masking file Alloy reads (in the app's folder; the deploy job writes its values). */
export function maskFilePath(app: string): string {
  return `${appDirs(app).app}/mask.re`;
}

/** The masking file's content until the deploy job writes the app's values: it never matches. */
export const EMPTY_MASK = "[^\\s\\S]";

/**
 * The comment that marks a scheduled check's key in the deploy user's authorized_keys, followed
 * by its repository (`opscrew-check:<owner>/<repo>`): each repository has its own key.
 */
export const CHECK_KEY_COMMENT = "opscrew-check:";

/** The check key's comment for a repository (`owner/repo`). */
export function checkKeyComment(repository: string): string {
  return `${CHECK_KEY_COMMENT}${repository}`;
}

// The scheduled restore drills (feature 029). Each is a copy of `@opscrew/iac-templates`' `drill/`
// constant named beside it; an agents test asserts they are equal.

/**
 * The scheduled drills' copy in the app's folder, which `snapshot.sh drill scheduled` reads
 * (`DRILL_RECIPE_DIR`).
 */
export const DRILL_RECIPE = ".drill-recipe";

/**
 * The file of {@link DRILL_RECIPE} with the copy's values (`.env.preview`'s), never planned
 * (`DRILL_VALUES_FILE`).
 */
export const DRILL_VALUES = "values.env";

/** {@link DRILL_RECIPE}'s file with the schedule, `weekly` or `daily` (`DRILL_RECIPE_SCHEDULE`). */
export const DRILL_SCHEDULE_FILE = "schedule";

/** The drills' own folder in the app's folder, a drill's copy in it (`DRILL_DIR`). */
export const DRILL_DIR = ".drill";

/** The drills' log in the app's folder, one line per run (`DRILLS_LOG`). */
export const DRILLS_LOG = ".snapshots/drills.log";

/** A scheduled drill's slot, in hours after the scheduled snapshot's (`DRILL_SLOT_AFTER_HOURS`). */
export const DRILL_SLOT_AFTER_HOURS = 3;

/** The longest a drill runs, in seconds, before its copy is removed (`DRILL_LIMIT_SECONDS`). */
export const DRILL_LIMIT_SECONDS = 30 * 60;

/** The minute of each hour at which the deploy user's crontab starts the scheduled drill. */
export const DRILL_MINUTE = 30;

/** `find`'s tests, from the recipe's folder, for its files but the values and dot-files. */
export const DRILL_FIND = `find . -type f ! -name '.*' ! -path ./${DRILL_VALUES}`;

/**
 * The end of the app's line for scheduled restore drills in the deploy user's crontab, matched
 * only at the end of the line, so `shop`'s never matches `shop-admin`'s.
 */
export function drillScheduleTag(app: string): string {
  return ` # opscrew-drill ${app}`;
}

/**
 * The deploy user's line that runs the app's scheduled drill each hour at {@link DRILL_MINUTE}:
 * the script drills only in its slot, {@link DRILL_SLOT_AFTER_HOURS} hours after the scheduled
 * snapshot's.
 */
export function drillCronLine(app: string): string {
  return `${DRILL_MINUTE} * * * * sh ${appDirs(app).app}/snapshot.sh drill scheduled > /dev/null 2>&1${drillScheduleTag(app)}`;
}

/** The drill's Compose project, `<app>-drill` (`drillProject`'s name), and its /srv/data folder. */
export function drillProject(app: string): { name: string; data: string } {
  const name = `${app}-drill`;
  return { name, data: appDirs(name).data };
}

/** The controllers' append-only action log in the app's folder (ADR 0042 D9). */
export const CONTROLLER_ACTIONS_LOG = ".controllers/actions.log";

/** In {@link CONTROLLER_READ}: the newest open alert, where each controller's newest line counts. */
const NEWEST_ALERT =
  "{last[c]=t s c s act; seq[c]=NR} else {delete last[c]; delete seq[c]}}} END {best=0; out=z; for (c in last) if (seq[c]>best) {best=seq[c]; out=last[c]} if (out!=z) print out}";

/**
 * The same in the longer form of the check key's command: of the alerts that are open, always the same
 * one, so two that last, each said again every hour, never take turns. First a crash loop, then the
 * servers on demand, which cost money, then the scaling; of one controller `refused-state` first.
 * - A line that is no alert closes all of its controller's alerts.
 * - Of a crash loop only the newest counts, and `recipe-changed` ends what its controller said before.
 * - Another alert is over when its controller said something else an hour and a half after it.
 */
const LASTING_ALERT =
  "{split(t,p,/[^0-9]/); y=p[1]; m=p[2]-3; if (m<0) {m+=12; y--} n=1440*(365*y+int(y/4)-int(y/100)+int(y/400)+int((153*m+2)/5)+p[3])+60*p[4]+p[5]; if (c ~ /^crash/ || (act s was[c]) ~ /^recipe| recipe/) from[c]=NR; was[c]=act; newest[c]=n; k=c s act; at[k]=n; seq[k]=NR; last[k]=t} else {from[c]=NR+1; was[c]=z}}} END {out=z; for (k in last) {split(k,q,s); c=q[1]; n=newest[c]-at[k]; if (seq[k]<from[c] || n>=90 || n<=-90) continue; r=(c ~ /^crash/ ? 1 : c ~ /^pool/ ? 2 : 3) (q[2] ~ /^refused-state/ ? 1 : q[2] ~ /^refused-budget/ ? 2 : 3) s k; if (out==z || r<best) {best=r; out=last[k] s k}} if (out!=z) print out}";

/**
 * The part of {@link CHECK_KEY_COMMAND} that reads an app's latest unresolved alerting line from
 * `.controllers/actions.log` (ADR 0042 D9). Bounded to the last 200 lines; prints only
 * `<ISO UTC time> <controller> <action>` (never `reason`, secrets, IPs or app logs), or nothing
 * after `controller` when no alert is open. Uses zero double quotes so it sits inside OpenSSH's
 * `command="..."`.
 */
const CONTROLLER_READ = `echo scheduled $a controller $(test -f $d${CONTROLLER_ACTIONS_LOG} && tail -n 200 $d${CONTROLLER_ACTIONS_LOG} 2>/dev/null | awk -v s=' ' -v Z=Z '{gsub(/\\\\\\042/,z); t=z; c=z; act=z; al=0; if (match($0, /[{,][ \\t]*\\042time\\042[ \\t]*:[ \\t]*\\042[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9](\\.[0-9]+)?Z\\042/)) {t=substr($0,RSTART,RLENGTH); sub(/^.*\\042time\\042[ \\t]*:[ \\t]*\\042/,z,t); sub(/(\\.[0-9]+)?Z\\042$/,z,t); t=t Z} if (match($0, /[{,][ \\t]*\\042controller\\042[ \\t]*:[ \\t]*\\042(crash-loop|autoscale)\\042/)) {c=substr($0,RSTART,RLENGTH); sub(/^.*\\042controller\\042[ \\t]*:[ \\t]*\\042/,z,c); sub(/\\042$/,z,c)} if (match($0, /[{,][ \\t]*\\042action\\042[ \\t]*:[ \\t]*\\042[a-z][a-z0-9-]*\\042/)) {act=substr($0,RSTART,RLENGTH); sub(/^.*\\042action\\042[ \\t]*:[ \\t]*\\042/,z,act); sub(/\\042$/,z,act)} if ($0 ~ /[{,][ \\t]*\\042alertOwner\\042[ \\t]*:[ \\t]*true([ \\t]*[,}])/) al=1; if (t!=z && c!=z && act!=z) {if (al || act ~ /^(rollback-once|stop-schema-unknown|stop-invalid-target|disarmed|already-rolled-back|recipe-changed|refused-state|refused-budget)$/) ${NEWEST_ALERT}');`;

/**
 * The part of {@link CHECK_KEY_COMMAND} that reads an app's `.stopped` marker (feature 079,
 * T7911). Bounded to 4 KiB; prints only `<ISO UTC time>` when the marker matches
 * `StoppedMarkerSchema` (`stoppedAt` + `runId`), or nothing after `stopped` when absent or
 * unreadable (never quoting raw text). Uses zero double quotes so it sits inside OpenSSH's
 * `command="..."`.
 */
const STOPPED_READ =
  "echo scheduled $a stopped $(test -f $d.stopped && dd if=$d.stopped bs=4096 count=1 2>/dev/null | awk '{b=b $0} END {if (b ~ /^[ \\t\\r\\n]*\\{/ && b ~ /\\}[ \\t\\r\\n]*$/ && b ~ /[{,][ \\t]*\\042runId\\042[ \\t]*:[ \\t]*\\042[A-Za-z0-9][A-Za-z0-9-]*\\042([ \\t]*[,}])/ && match(b, /[{,][ \\t]*\\042stoppedAt\\042[ \\t]*:[ \\t]*\\042[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z\\042/)) {t=substr(b,RSTART,RLENGTH); sub(/^.*\\042stoppedAt\\042[ \\t]*:[ \\t]*\\042/,z,t); sub(/\\042$/,z,t); print t}}');";

/**
 * The same in the longer form of the check key's command: a promotion's marker is no stop, as the app
 * runs on under it. One left half way would silence the check otherwise.
 */
const LONG_STOPPED_READ = STOPPED_READ.replace(
  "&& match(b, ",
  "&& b !~ /[{,][ \\t]*\\042runId\\042[ \\t]*:[ \\t]*\\042promotion-/ && match(b, ",
);

/**
 * The part of {@link CHECK_KEY_COMMAND} that reads an app's last scheduled restore drill, and
 * since when its schedule has had a scheduled snapshot to restore.
 */
const DRILL_READ = [
  `echo scheduled $a drill $(grep -aE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z scheduled (healthy|unhealthy|not-restored|failed) ' $d${DRILLS_LOG} 2>/dev/null | tail -n 1 | cut -d ' ' -f 1,3);`,
  `s=$(stat -c %Y $d${DRILL_RECIPE}/${DRILL_SCHEDULE_FILE} 2>/dev/null) && o=$(ls $d.snapshots 2>/dev/null | grep -xE '[0-9]{8}T[0-9]{6}Z' | head -n 1) && test x$o != x && t=$(stat -c %Y $d.snapshots/$o) && echo scheduled $a since $((s>t?s:t)) || true;`,
].join(" ");

/** The per-app scheduled snapshot body shared by the current and older check key commands. */
const SNAPSHOTS_BODY = [
  "echo scheduled $a at $(stat -c %Y $l);",
  "m=$(grep -anE '^[0-9]{8}T[0-9]{6}Z$' $l | tail -n 1);",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "test -z $m || echo scheduled $a id ${m#*:};",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "echo scheduled $a after $(tail -n +$((${m%%:*}+1)) $l | grep -c '[^[:space:]]');",
  "for p in $d.snapshots/*.partial; do",
  "if test -d $p; then flock -n $d.start.lock true || echo scheduled $a running; fi;",
  "break;",
  "done;",
].join(" ");

/**
 * The part of {@link CHECK_KEY_COMMAND} that reads an encrypted app's lock state from
 * `/run/opscrew/unlocked/<app>` (feature 081, ADR 0044 D2). Emits nothing for apps without
 * `.crypt/`. When locked, also emits the server's boot uptime in seconds (`scheduled <app> crypt
 * boot <seconds>`) so the scheduled check alerts once locked longer than two intervals.
 * Double-quote-free so it fits inside OpenSSH `command="..."`.
 */
const CRYPT_READ =
  "if test -d $d.crypt; then if test -f /run/opscrew/unlocked/$a; then echo scheduled $a crypt unlocked $(stat -c %Y /run/opscrew/unlocked/$a 2>/dev/null || echo 0); else echo scheduled $a crypt locked; echo scheduled $a crypt boot $(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0); fi; fi;";

/**
 * The part only a server of an app with a PostgreSQL standby (057) gets ({@link checkKeyCommand}'s
 * `standby`, feature 100): for each service of the app with a standby (`services/<db>/pg_hba.conf`
 * in its folder), three fixed `SELECT`s in the database's container, read-only and bounded, printed as
 * `scheduled <app> standby <db> connected <standby>` for each standby connected, `… slot <slot>
 * <wal_status>` for each slot and, when all of it was read on a primary, `… read`. Nothing when
 * the database didn't answer, or is itself a standby: the check then says it doesn't know. All the
 * databases of the server have 30 seconds together, at most 20 each: the check gives the login and
 * everything the key reads 60, and the disk's figures, printed first, must not be lost with them. Only
 * names and states in these forms are printed. Without `"`, as it sits inside `command="..."`.
 */
const STANDBY_READ = [
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "for f in ${d}services/*/pg_hba.conf; do",
  "test -f $f || continue;",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "s=${f%/*}; s=${s##*/};",
  "case $s in -*|*[!a-z0-9-]*) continue;; esac;",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "e=${e:-$(($(date +%s)+30))}; n=$((e-$(date +%s))); test $n -gt 0 || continue; test $n -lt 20 || n=20;",
  `timeout -s KILL $n docker compose -p $a exec -T -e PGOPTIONS='${POSTGRES_SESSION} -c statement_timeout=5000 -c default_transaction_read_only=on' $s`,
  "psql -X -q -At -v ON_ERROR_STOP=1 -U app -d app",
  "-c 'SELECT 1, application_name, state FROM pg_stat_replication'",
  "-c 'SELECT 2, slot_name, wal_status FROM pg_replication_slots'",
  "-c 'SELECT 3, pg_is_in_recovery(), 0'",
  "</dev/null 2>/dev/null | sed -nE",
  "'s/^1\\|([a-z][a-z0-9-]*)\\|([a-z]+)$/scheduled '$a' standby '$s' connected \\1/p;",
  "s/^2\\|([a-z0-9_]+)\\|([a-z]*)$/scheduled '$a' standby '$s' slot \\1 \\2/p;",
  "s/^3\\|f\\|0$/scheduled '$a' standby '$s' read/p';",
  "done;",
].join(" ");

/**
 * The only command the check's key can run (OpenSSH's forced command), whatever the client asks.
 * It only reads, and it is one line with no `"`, as it sits inside `command="..."`. In the C
 * locale (any byte is text to grep), it prints
 * `df -P -B1 /`, then the line `scheduled` (an older OpsCrew's key, which ran only `df`, prints
 * none), then, for each app folder under `/srv/apps`:
 * - when `.snapshots/scheduled.log` exists (feature 024), lines starting with `scheduled <app> `:
 *   - `at <seconds>`: when the log was last written, in Unix seconds;
 *   - `id <id>`: the log's last scheduled snapshot id line, which `snapshot.sh` prints once the
 *     snapshot is taken; none without one;
 *   - `after <n>`: how many non-empty lines follow it (all of them without one);
 *   - `running`: a snapshot is being taken (a `.partial` folder while the app's start lock is held);
 *   - `drill`, then the end and result of the last scheduled restore drill that ran (feature 029),
 *     from `.snapshots/drills.log`: nothing after `drill` when none has;
 *   - `since <seconds>`, while the app has scheduled restore drills (`.drill-recipe/schedule`) and
 *     a scheduled snapshot: the later of the schedule file's time and the oldest scheduled snapshot
 *     folder's, in Unix seconds;
 * - `controller`, followed by `<ISO UTC time> <controller> <action>` when `.controllers/actions.log`
 *   has an unresolved alerting line (feature 058, ADR 0042 D9), or nothing after `controller` when
 *   none is open;
 * - `stopped`, followed by `<ISO UTC time>` when `.stopped` is present (feature 079);
 * - `crypt`, when `.crypt/` exists (feature 081, ADR 0044): `crypt locked` (plus `crypt boot
 *   <seconds>`) or `crypt unlocked <seconds>`; nothing for unencrypted apps.
 *
 * Nothing else of the logs. `CHECK_COMMAND` in `@opscrew/iac-templates`' `check.mjs` is a copy,
 * which the server's own runner runs, and its `scheduledLog` the same reading of a log's lines.
 */
const STOPPED_CHECK_KEY_TAIL = [
  "echo scheduled &&",
  `for d in ${APPS_DIR}/*/; do`,
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "a=${d%/}; a=${a##*/};",
  "case $a in *[!a-z0-9-]*) continue;; esac;",
  "l=$d.snapshots/scheduled.log;",
  `if test -f $l; then if grep -qxF 'skipped: the app is stopped' $l && test $(grep -c '[^[:space:]]' $l) -eq 1; then echo scheduled $a skipped; else ${SNAPSHOTS_BODY} fi; ${DRILL_READ} fi;`,
  CONTROLLER_READ,
  STOPPED_READ,
  "done",
].join(" ");

/**
 * What the scheduled check reads of the marks the controllers' runs leave (`controller-run.ts`):
 * `scheduled <app> runs <the server's clock> <seconds since it started>`, then for each controller
 * `scheduled <app> run <controller> <when it last ran> <result> <since>`, only from a line in that form. With
 * {@link STANDBY_READ} it is all that the longer form of the check key's command has, which a
 * server of an app with a PostgreSQL standby or a scaling controller gets: one form for both, so
 * two apps on one server never put each other's key line back.
 */
const RUNS_READ =
  "echo scheduled $a runs $(date +%s) $(cut -d. -f1 /proc/uptime 2>/dev/null); for c in crash-loop autoscale pool; do sed -nE '1s/^([0-9]{1,12} [a-z][a-z-]{0,31} [0-9]{1,12})$/scheduled '$a' run '$c' \\1/p' $d.controllers/$c.run 2>/dev/null || true; done;";

/** The end of {@link checkKeyCommand}, up to the loop's `done`. */
const CHECK_KEY_LOOP = [
  "echo scheduled &&",
  `for d in ${APPS_DIR}/*/; do`,
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "a=${d%/}; a=${a##*/};",
  "case $a in *[!a-z0-9-]*) continue;; esac;",
  "l=$d.snapshots/scheduled.log;",
  `if test -f $l; then if grep -qxF 'skipped: the app is stopped' $l && test $(grep -c '[^[:space:]]' $l) -eq 1; then echo scheduled $a skipped; else ${SNAPSHOTS_BODY} fi; ${DRILL_READ} fi;`,
  CONTROLLER_READ,
  STOPPED_READ,
  CRYPT_READ,
].join(" ");

const CHECK_KEY_TAIL = `${CHECK_KEY_LOOP} done`;

/**
 * The end of the longer form ({@link checkKeyCommand}'s `standby`). It also takes the alerts of the
 * program that makes and deletes servers on demand (feature 100), and chooses among those that last.
 */
const LONG_CHECK_KEY_TAIL = `${CHECK_KEY_LOOP.replace(
  "(crash-loop|autoscale)",
  "(crash-loop|autoscale|pool)",
)
  .replace(NEWEST_ALERT, LASTING_ALERT)
  .replace(STOPPED_READ, () => LONG_STOPPED_READ)} ${RUNS_READ} ${STANDBY_READ} done`;

/** The check key's command before it read encrypted data lock state (feature 079). */
export const STOPPED_CHECK_KEY_COMMAND = `export LC_ALL=C; df -P -B1 / && ${STOPPED_CHECK_KEY_TAIL}`;

/** The check key's command before it read `.stopped` and stopped snapshot skips (feature 058). */
export const PRE_STOPPED_CHECK_KEY_COMMAND = [
  "export LC_ALL=C; df -P -B1 / && echo scheduled &&",
  `for d in ${APPS_DIR}/*/; do`,
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "a=${d%/}; a=${a##*/};",
  "case $a in *[!a-z0-9-]*) continue;; esac;",
  "l=$d.snapshots/scheduled.log;",
  `if test -f $l; then ${SNAPSHOTS_BODY} ${DRILL_READ} fi;`,
  CONTROLLER_READ,
  "done",
].join(" ");

/** The storage folder: absolute, not `/`, without a `.` or `..` segment. */
export const StorageRootSchema = z
  .string()
  .regex(/^(\/[A-Za-z0-9._-]{1,255}){1,32}$/, {
    message: "must be an absolute folder such as /srv/storage",
  })
  .refine((dir) => dir.split("/").every((part) => part !== "." && part !== ".."), {
    message: "must not have a . or .. segment",
  });

/**
 * POSIX ERE / JS RegExp mirroring {@link StorageRootSchema}: 1 to 32 segments starting with
 * `[A-Za-z0-9_-]` (so `.` and `..` segments and `//` are rejected, Low 2).
 */
export const STORAGE_ROOT_ERE = "(/[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}){1,32}";

export const STORAGE_CHECK_PREFIX = "export LC_ALL=C; df -P -B1 / && (test -d ";

/**
 * Renders the forced check-key command for a server, measuring `/` and `storageRoot` when present
 * (defaults to `/srv/storage`; on an own storage server, its validated `storage.dir`, L1). With
 * `standby` it also reads the app's PostgreSQL standby and its controllers' runs
 * ({@link LONG_CHECK_KEY_TAIL}); without, it is the command every other server has.
 */
export function checkKeyCommand(storageRoot = "/srv/storage", standby = false): string {
  const root = StorageRootSchema.parse(storageRoot);
  return `${STORAGE_CHECK_PREFIX}${root} && df -P -B1 ${root} | tail -n 1 || true) && ${standby ? LONG_CHECK_KEY_TAIL : CHECK_KEY_TAIL}`;
}

export const CHECK_KEY_COMMAND = checkKeyCommand("/srv/storage");

/** The check key's command before it also measured `/srv/storage` or crypt lock (feature 076/079): an older form. */
export const CONTROLLERS_CHECK_KEY_COMMAND = `export LC_ALL=C; df -P -B1 / && ${STOPPED_CHECK_KEY_TAIL}`;

/** The check key's command before it read restore drills (feature 024): an older form. */
export const SNAPSHOTS_CHECK_KEY_COMMAND = [
  "export LC_ALL=C; df -P -B1 / && echo scheduled &&",
  `for d in ${APPS_DIR}/*/; do`,
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "a=${d%/}; a=${a##*/};",
  "case $a in *[!a-z0-9-]*) continue;; esac;",
  "l=$d.snapshots/scheduled.log;",
  "test -f $l || continue;",
  SNAPSHOTS_BODY,
  "done",
].join(" ");

/** The check key's command before it read controller alerts (feature 029): an older form. */
export const DRILLS_CHECK_KEY_COMMAND = [
  "export LC_ALL=C; df -P -B1 / && echo scheduled &&",
  `for d in ${APPS_DIR}/*/; do`,
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "a=${d%/}; a=${a##*/};",
  "case $a in *[!a-z0-9-]*) continue;; esac;",
  "l=$d.snapshots/scheduled.log;",
  "test -f $l || continue;",
  SNAPSHOTS_BODY,
  DRILL_READ,
  "done",
].join(" ");

/**
 * A repository's check key line in authorized_keys, as the spike tested it under OpsCrew's sshd
 * settings: `restrict` turns off terminals and forwarding, and the forced command runs only
 * {@link checkKeyCommand}. `publicKey` is `<type> <base64>`, `repository` is `owner/repo`.
 */
export function checkKeyLine(
  publicKey: string,
  repository: string,
  storageRoot?: string,
  standby = false,
): string {
  return `restrict,command="${checkKeyCommand(storageRoot, standby)}" ${publicKey} ${checkKeyComment(repository)}`;
}

/**
 * `text` as a literal in both an ERE (`grep -E`) and a JavaScript RegExp: a backslash before each
 * character that is special in either. `]` and `}` are literal in both when no `[` or `{` opens
 * them, and newer GNU greps warn about a backslash before them.
 */
function literalRe(text: string): string {
  return text.replace(/[\\^$.|?*+()[{]/g, "\\$&");
}

/**
 * ERE (and JavaScript RegExp) for a check key line in OpsCrew's form, of any repository, with
 * {@link checkKeyCommand} for any valid storage root path (L1, Low 2): the deploy-key step keeps
 * it, and inspection lists its repository. POSIX ERE (`grep -E`) does not support backreferences
 * (`\1`), so the two storage-root positions are validated independently with
 * {@link STORAGE_ROOT_ERE} rather than tied together. A line with an older OpsCrew's command
 * ({@link OLD_CHECK_KEY_LINE_RE}) is no check key, so the check-key step writes the line again.
 */
export const CHECK_KEY_LINE_RE = checkKeyLineRe(
  `(${literalRe(CHECK_KEY_TAIL)}|${literalRe(LONG_CHECK_KEY_TAIL)})`,
);

/** {@link CHECK_KEY_LINE_RE} for a line whose command also reads a standby and the controllers' runs. */
export const STANDBY_CHECK_KEY_LINE_RE = checkKeyLineRe(literalRe(LONG_CHECK_KEY_TAIL));

function checkKeyLineRe(tail: string): string {
  return `^restrict,command="${literalRe(STORAGE_CHECK_PREFIX)}${STORAGE_ROOT_ERE}${literalRe(" && df -P -B1 ")}${STORAGE_ROOT_ERE}${literalRe(" | tail -n 1 || true) && ")}${tail}" [^ ]+ [^ ]+ ${CHECK_KEY_COMMENT}[^ ]+$`;
}

/**
 * ERE (and JavaScript RegExp) for an older OpsCrew's check key line, which ran only `df`, read
 * only scheduled snapshots, or read snapshots and restore drills without controller alerts: the
 * deploy-key step keeps it too, and inspection lists it with neither the deploy keys nor the check
 * keys, so the check reads what it reads until the check-key step replaces it.
 */
const STORAGE_PRE_CRYPT_CMD_RE = `${literalRe(STORAGE_CHECK_PREFIX)}${STORAGE_ROOT_ERE}${literalRe(" && df -P -B1 ")}${STORAGE_ROOT_ERE}${literalRe(" | tail -n 1 || true) && ")}${literalRe(STOPPED_CHECK_KEY_TAIL)}`;

export const OLD_CHECK_KEY_LINE_RE = `^restrict,command="(df -P -B1 /|${literalRe(SNAPSHOTS_CHECK_KEY_COMMAND)}|${literalRe(DRILLS_CHECK_KEY_COMMAND)}|${literalRe(PRE_STOPPED_CHECK_KEY_COMMAND)}|${literalRe(CONTROLLERS_CHECK_KEY_COMMAND)}|${STORAGE_PRE_CRYPT_CMD_RE})" [^ ]+ [^ ]+ ${CHECK_KEY_COMMENT}[^ ]+$`;

/** The recipe file that is the preview command, the only one written runnable (0755). */
export const PREVIEW_COMMAND_FILE = "bin/opscrew-preview";

/**
 * A preview environment's command (feature 022), `/srv/apps/<app>/bin/opscrew-preview` in its
 * recipe folder: the preview key's forced command, and what the deploy user's cron runs for idle
 * previews.
 */
export function previewCommand(app: string): string {
  return `${appDirs(app).app}/${PREVIEW_COMMAND_FILE}`;
}

/**
 * The end of the app's line for scheduled snapshots in the deploy user's crontab (feature 024),
 * which the deploy writes: a copy of the tag in `@opscrew/iac-templates`' `workflow/snapshots.ts`.
 * Matched only at the end of the line, so `shop`'s never matches `shop-admin`'s.
 */
export function snapshotScheduleTag(app: string): string {
  return ` # opscrew-snapshots ${app}`;
}

/**
 * The name of the app's snapshots folder in its folder (feature 024). A copy of `SNAPSHOTS_DIR` in
 * `@opscrew/iac-templates`' `workflow/snapshots.ts`.
 */
export const SNAPSHOTS_NAME = ".snapshots";

/**
 * The app's snapshots (feature 024), `/srv/apps/<app>/.snapshots`: data, which a teardown keeps
 * unless it deletes the app's data.
 */
export function snapshotsDir(app: string): string {
  return `${appDirs(app).app}/${SNAPSHOTS_NAME}`;
}

/**
 * The folders and the file in an app's folder where a Docker game server's agent keeps its data:
 * the world (`game-data`), its backups (`game-backups`), the config recovery copies
 * (`game-config-recovery`) and its action log (`game-agent.audit.jsonl`). Data, which a teardown
 * keeps unless it deletes the app's data. Copies of `GAME_AGENT_DATA_PREFIX`,
 * `GAME_AGENT_BACKUP_PREFIX`, `GAME_AGENT_RECOVERY_PREFIX` and `GAME_AGENT_AUDIT_LOG_FILE` in
 * `@opscrew/iac-templates`' `runtime/game-agent.ts`.
 */
export const GAME_DATA_ENTRIES = [
  "game-data",
  "game-backups",
  "game-config-recovery",
  "game-agent.audit.jsonl",
] as const;

/**
 * The files of a recipe's folder that a recipe leaves out: the preview values and the preview
 * command's log. No recipe file takes their names, and inspection never reads them.
 */
export const RECIPE_LEFT_OUT: readonly string[] = ["values.env", "previews.log"];

/** `find`'s tests that skip {@link RECIPE_LEFT_OUT} in a recipe's folder (`find .` from it). */
export const RECIPE_LEFT_OUT_FIND = RECIPE_LEFT_OUT.map((name) => `! -path ./${name}`).join(" ");

/**
 * The comment that marks a preview environment's key in the deploy user's authorized_keys,
 * followed by its repository and app (`opscrew-preview:<owner>/<repo>:<app>`).
 */
export const PREVIEW_KEY_COMMENT = "opscrew-preview:";

/** The preview key's comment for a repository (`owner/repo`) and a preview environment's app. */
export function previewKeyComment(repository: string, app: string): string {
  return `${PREVIEW_KEY_COMMENT}${repository}:${app}`;
}

/**
 * A preview environment's key line in authorized_keys: `restrict` turns off terminals and
 * forwarding, and whatever it asks, the server runs only the app's preview command, which reads
 * the request from `SSH_ORIGINAL_COMMAND`. `publicKey` is `<type> <base64>`.
 */
export function previewKeyLine(publicKey: string, repository: string, app: string): string {
  return `restrict,command="${previewCommand(app)}" ${publicKey} ${previewKeyComment(repository, app)}`;
}

/** ERE for a preview key line in OpsCrew's form, of any app: the deploy-key step keeps it. */
export const PREVIEW_KEY_LINE_RE = `^restrict,command="${APPS_DIR}/[a-z0-9][a-z0-9-]*/${PREVIEW_COMMAND_FILE}" [^ ]+ [^ ]+ ${PREVIEW_KEY_COMMENT}[^ ]+$`;

/**
 * The comment that marks an encrypted environment's unlock key in the deploy user's
 * authorized_keys (feature 081, ADR 0044), followed by `<owner>/<repo>:<app>`.
 */
export const UNLOCK_KEY_COMMENT = "opscrew-unlock:";

/** The unlock key's comment for a repository (`owner/repo`) and app (`<app>`). */
export function unlockKeyComment(repository: string, app: string): string {
  return `${UNLOCK_KEY_COMMENT}${repository}:${app}`;
}

/** Forced command for an encrypted app's scheduled-check unlock key (ADR 0044 D3). */
export function unlockKeyCommand(app: string): string {
  return `sudo -n /usr/local/sbin/opscrew-unlock ${app} check`;
}

/**
 * An encrypted environment's unlock key line in authorized_keys (feature 081, FR-8115):
 * `restrict` turns off terminals and forwarding, and whatever the client asks
 * (`SSH_ORIGINAL_COMMAND` is ignored), OpenSSH runs only `sudo -n /usr/local/sbin/opscrew-unlock
 * <app> check`. `publicKey` is `<type> <base64>`.
 */
export function unlockKeyLine(publicKey: string, repository: string, app: string): string {
  return `restrict,command="${unlockKeyCommand(app)}" ${publicKey} ${unlockKeyComment(repository, app)}`;
}

/** ERE for an unlock key line in OpsCrew's form, of any app: the deploy-key step keeps it. */
export const UNLOCK_KEY_LINE_RE = `^restrict,command="sudo -n /usr/local/sbin/opscrew-unlock [a-z0-9][a-z0-9-]* check" [^ ]+ [^ ]+ ${UNLOCK_KEY_COMMENT}[^ ]+$`;

/**
 * The deploy user's cron line that removes a preview environment's idle previews, hourly at a
 * minute from the app's name (1 to 59, so apps on one server spread out and none runs at 0).
 */
export function previewCronLine(app: string): string {
  const minute = 1 + (Number.parseInt(sha256Hex(app).slice(0, 8), 16) % 59);
  return `${minute} * * * * ${previewCommand(app)} gc`;
}

/**
 * Largest file of a preview recipe the adapter accepts. Its files reach the server on the apply's
 * standard input, not in the script.
 */
export const MAX_RECIPE_FILE_BYTES = 64 * 1024;

/** Largest set of preview values (`values.env`) the adapter accepts. */
export const MAX_PREVIEW_VALUES_BYTES = 64 * 1024;

/** Seconds before the server undoes an SSH or firewall change on its own. */
export const DEFAULT_DEAD_MAN_SECONDS = 180;

/** The longest a private interface's settings stay without a proven new login (feature 126). */
export const PRIVATE_INTERFACE_DEAD_MAN_SECONDS = 120;

/** First line of OpsCrew's sshd drop-in. */
export const SSHD_HEADER =
  "# Managed by OpsCrew. `opscrew destroy --undo-host` puts the previous setting back.";

/** sshd's moduli file (an openssh-server conffile, never changed). */
export const SSHD_MODULI = "/etc/ssh/moduli";
/** OpsCrew's copy of it with only the groups of 3072 bits and more, read through `ModuliFile`. */
export const SSHD_MODULI_FILE = "/etc/ssh/moduli.opscrew";

/** The `awk` program that keeps only the moduli of 3072 bits and more (research R8). */
export const MODULI_FILTER = "$5 >= 3071";

/** The ECDSA host key algorithms a pinned host key may have. */
export const ECDSA_HOST_KEY_TYPES = [
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
] as const;
export type EcdsaHostKeyType = (typeof ECDSA_HOST_KEY_TYPES)[number];

/**
 * The content of OpsCrew's sshd drop-in for the sshd step's parameters: the login settings, and
 * the key exchanges, ciphers, MACs and host key algorithms of ssh-audit's Ubuntu 24.04 guide
 * (research R8). The user-key types (`PubkeyAcceptedAlgorithms` and the like) stay as they are,
 * so other accounts' ECDSA or FIDO keys keep working.
 */
export function sshdDropIn(p: {
  permitRootLogin: string;
  disablePasswords: boolean;
  kbdInteractiveOff: boolean;
  /** sshd knows `ModuliFile` (OpenSSH 8.6 and later), so it reads {@link SSHD_MODULI_FILE}. */
  moduliFile: boolean;
  /** The pinned host key's ECDSA algorithm, which keeps the ECDSA host key offered. */
  ecdsaHostKey?: EcdsaHostKeyType | undefined;
}): string {
  return [
    SSHD_HEADER,
    `PermitRootLogin ${p.permitRootLogin}`,
    ...(p.disablePasswords ? ["PasswordAuthentication no"] : []),
    ...(p.kbdInteractiveOff ? ["KbdInteractiveAuthentication no"] : []),
    "KexAlgorithms sntrup761x25519-sha512@openssh.com,curve25519-sha256,curve25519-sha256@libssh.org,diffie-hellman-group18-sha512,diffie-hellman-group-exchange-sha256,diffie-hellman-group16-sha512",
    "Ciphers chacha20-poly1305@openssh.com,aes256-gcm@openssh.com,aes256-ctr,aes192-ctr,aes128-gcm@openssh.com,aes128-ctr",
    "MACs hmac-sha2-512-etm@openssh.com,hmac-sha2-256-etm@openssh.com,umac-128-etm@openssh.com",
    "HostKey /etc/ssh/ssh_host_ed25519_key",
    "HostKey /etc/ssh/ssh_host_rsa_key",
    ...(p.ecdsaHostKey ? ["HostKey /etc/ssh/ssh_host_ecdsa_key"] : []),
    `HostKeyAlgorithms sk-ssh-ed25519-cert-v01@openssh.com,ssh-ed25519-cert-v01@openssh.com,rsa-sha2-512-cert-v01@openssh.com,rsa-sha2-256-cert-v01@openssh.com,sk-ssh-ed25519@openssh.com,ssh-ed25519,rsa-sha2-512,rsa-sha2-256${p.ecdsaHostKey ? `,${p.ecdsaHostKey}` : ""}`,
    ...(p.moduliFile ? [`ModuliFile ${SSHD_MODULI_FILE}`] : []),
    "",
  ].join("\n");
}

/** ufw rule comments that mark rules OpsCrew added. */
export const UFW_SSH_COMMENT = "opscrew-ssh";
export const UFW_WEB_COMMENT = "opscrew-web";
export const UFW_PUBLIC_PORT_COMMENT = "opscrew-public-port";
/**
 * The private network's rules: its WireGuard port, SSH on its interface, and the host's own Docker
 * networks to its private address.
 */
export const UFW_NETWORK_COMMENT = "opscrew-network";
export const UFW_NETWORK_SSH_COMMENT = "opscrew-network-ssh";
export const UFW_NETWORK_LOCAL_COMMENT = "opscrew-network-local";
/** A device's rule to an admin page of a game that runs without Docker (feature 120). */
export const UFW_ADMIN_PAGE_COMMENT = "opscrew-admin-page";
/** Edge-bridge rule to a native game's public admin page (feature 120 wave 2): only `opscrew-edge-host`, never the internet. */
export const UFW_ADMIN_EDGE_COMMENT_PREFIX = "opscrew-admin-edge-";

/** ufw comment marking edge-bridge rules for a native game app's public admin pages. */
export function adminEdgeUfwComment(app: string): string {
  return `${UFW_ADMIN_EDGE_COMMENT_PREFIX}${app}`;
}

/** Web rules OpsCrew opens in public mode (HTTP, HTTPS and HTTP/3). */
export const WEB_RULES = ["80/tcp", "443/tcp", "443/udp"] as const;

/** Supported operating systems: the Ubuntu LTS and Debian stable releases Docker supports. */
export const SUPPORTED_OS: Readonly<Record<string, readonly string[]>> = {
  ubuntu: ["22.04", "24.04", "26.04"],
  debian: ["12", "13"],
};

export const SUPPORTED_ARCH = ["amd64", "arm64"] as const;

/**
 * Largest Compose file the adapter accepts from the caller. Scripts travel as one shell argument,
 * and Linux limits a single argument to 128 KiB; two base64 Compose files must fit with room.
 */
export const MAX_COMPOSE_BYTES = 16 * 1024;

/**
 * Largest file of the monitoring stack the adapter accepts (its dashboards). Its files reach the
 * server on the apply's standard input, not in the script, so they need not fit in one argument.
 */
export const MAX_STACK_FILE_BYTES = 256 * 1024;

/** Largest script the adapter sends (well under Linux's 128 KiB per-argument limit). */
export const MAX_SCRIPT_BYTES = 100 * 1024;

/**
 * A lower-case domain name such as `shop.example.com` (`HostnameSchema`'s pattern); the address
 * updater's script checks its config's record name with it.
 */
export const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** Default copy proxy port on each remote copy server (`APP_COPY_PROXY_PORT`). */
export const AUTOSCALE_COPY_PROXY_PORT = 18090;
