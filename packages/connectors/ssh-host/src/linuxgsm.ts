// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Hash-approved root-owned host step for the bare-metal LinuxGSM game-server runtime
 * (ADR 0043 bare-metal LinuxGSM amendment, feature 082, issue #346).
 *
 * Installs a dedicated unprivileged user (`gamesrv-<app>`, nologin shell), home
 * `/srv/gamesrv/<app>` (`0750`), private tmux socket dir `/srv/gamesrv/<app>/.tmux` (`0700`,
 * created as the game user so root never follows symlinks inside the game home),
 * SHA-256-verified `linuxgsm.sh` (downloaded in a root-only temp dir, written and hashed as the
 * game user) and a hardened `opscrew-gamesrv-<app>.service` unit. The optional game-server action
 * agent is a separate `game-agent` step (`native-game-agent.ts`). Removal stops the unit and
 * deletes it with any agent files an older version left; with `purgeData` it also deletes the game
 * user and its files.
 *
 * Always runs as `root` (never in `LOGIN_STEPS`) so neither the game user nor the deploy user can
 * alter the systemd unit or the pinned `linuxgsm.sh` without a fresh SHA-256 hash-approved host
 * plan.
 *
 * With `ports` the step also writes the game's moved ports as the game user, and on a server
 * OpsCrew created it opens the game's public ports in ufw under the game's own comment
 * (feature 094, `linuxgsm-ports.ts`).
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import {
  BEDROCK_PUBLIC_IP_FACTS,
  BEDROCK_PUBLIC_IP_PARAMS,
  bedrockPublicIpInPlace,
  bedrockPublicIpLines,
  bedrockPublicIpParams,
  bedrockPublicIpParamsIssue,
  bedrockPublicIpPaths,
  bedrockPublicIpTitle,
  bedrockPublicIpUnitLines,
  bedrockPublicIpVariables,
  INSPECT_BEDROCK_PUBLIC_IP,
  parseBedrockPublicIpFacts,
} from "./bedrock-public-ip";
import { adminEdgeUfwComment, EDGE_DIR } from "./constants";
import type { HostFacts } from "./facts";
import { GAME_MIGRATION_ID_RE, LINUXGSM_SERVER_SCRIPT_RE } from "./game-constants";
import {
  GAME_MIGRATE_DIR_AND_LOCK_HELPERS,
  GAME_MIGRATE_ROOT_DIR,
  gameMigrateAppDir,
  gameMigrateArchivePath,
  gameMigrateArchiveShaPath,
  gameMigrateDir,
  gameMigrateLockPath,
  gameMigrateManifestPath,
  gameMigrateStatePath,
} from "./game-migrate";
import { GAME_MIGRATE_SEED_HELPERS } from "./game-migrate-copy";
import { DOCKER_LINUXGSM_HOME } from "./game-migrate-layout";
import {
  FIRST_PASSWORD_CHECK,
  FIRST_PASSWORD_FUNCTIONS,
  FIRST_PASSWORD_INSPECTION,
  FIRST_PASSWORD_VERIFY,
  firstPasswordApply,
  firstPasswordParams,
  LINUXGSM_FIRST_PASSWORD_FACTS,
  LINUXGSM_FIRST_PASSWORD_SETTINGS,
  parseFirstPasswordFacts,
} from "./linuxgsm-first-password";
import {
  ADMIN_EDGE_OWN_FUNCTION,
  ADMIN_EDGE_SITE_FUNCTIONS,
  checkLinuxGsmPortParams,
  type DesiredLinuxGsmPorts,
  LINUXGSM_ADMIN_EDGE_SITE_VERIFY,
  LINUXGSM_ADMIN_EDGE_UFW_REMOVAL,
  LINUXGSM_ADMIN_EDGE_UFW_VERIFY,
  LINUXGSM_PORT_FACTS,
  LINUXGSM_PORT_PARAMS,
  type LinuxGsmPortParams,
  linuxGsmPortFindings,
  linuxGsmPortInspection,
  linuxGsmPortParams,
  linuxGsmPortScriptParams,
  linuxGsmPortScripts,
  linuxGsmPortState,
  linuxGsmPortTitle,
  linuxGsmUfwComment,
  linuxGsmUfwRemoval,
  linuxGsmUfwVerify,
  parseLinuxGsmPortFacts,
  portFilesParam,
  portVariablesParam,
  retainPortsIssue,
  retainPortsParam,
  retainPortsScriptParams,
  retainPortsTitle,
  stopGameLines,
  UFW_RULES_FUNCTION,
} from "./linuxgsm-ports";
import {
  LINUXGSM_STEAM_FACTS,
  parseSteamFacts,
  STEAM_ANY_INSPECTION,
  STEAM_FUNCTIONS,
  STEAM_INSTALL_ANSWERS,
  STEAM_MARKS,
  STEAM_READ_VALUES,
  STEAM_REMOVAL,
  type SteamLogin,
  SteamLoginParamSchema,
  steamInspection,
  steamInstallCommand,
  steamLoginScriptParams,
  steamWriteLines,
} from "./linuxgsm-steam";
import {
  type DesiredNativeAgent,
  nativeAgentInstallStep,
  nativeAgentPaths,
  nativeAgentProbe,
  nativeAgentRemovalStep,
} from "./native-game-agent";
import { type HostPrivilege, readAsRoot } from "./privilege";
import {
  holdPath,
  removeRestoreGuard,
  restoreGuardThere,
  restoreHolds,
  verifyNoRestoreGuard,
} from "./restore-guard";
import { APT_FUNCTIONS, buildScript, FAIL_FUNCTION, shellQuote } from "./shell";
import {
  type DesiredStartScript,
  INSPECT_START_SCRIPT,
  parseStartScriptFacts,
  REMOVE_START_SCRIPT,
  START_SCRIPT_FACTS,
  START_SCRIPT_MINUTES,
  START_SCRIPT_PARAMS,
  type StartScriptGame,
  startScriptInPlace,
  startScriptLines,
  startScriptParams,
  startScriptParamsIssue,
  startScriptPaths,
  startScriptTitle,
  startScriptUnitLines,
  startScriptVariables,
} from "./start-script";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostPlan,
  type HostStep,
  Sha256Schema,
} from "./types";

/** Root directory holding per-app bare-metal LinuxGSM game server homes. */
export const LINUXGSM_ROOT_DIR = "/srv/gamesrv";

/** Root-owned directory holding per-app pending install markers (`<app>.installing`). */
export const LINUXGSM_ETC_DIR = "/etc/opscrew/gamesrv";

/** Systemd unit directory for OpsCrew bare-metal LinuxGSM units. */
export const LINUXGSM_SYSTEMD_DIR = "/etc/systemd/system";

export const LINUXGSM_UNIT_HEADER =
  "# Managed by OpsCrew (feature 082, ADR 0043). Do not edit by hand.";

/** Sudoers drop-in directory of the native game agent's fixed-argument rules. */
export const LINUXGSM_SUDOERS_DIR = "/etc/sudoers.d";

/** Root-owned directory holding the native game agent's helpers. */
export const LINUXGSM_LIBEXEC_DIR = "/usr/local/libexec";

export { LINUXGSM_SERVER_SCRIPT_RE } from "./game-constants";

/** Strict Linux username for the journal helper's sudoers rule. */
const LINUX_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/** Strict Debian/Ubuntu apt package name (optionally `:i386`). */
const APT_PACKAGE_RE = /^[a-z0-9][a-z0-9+.-]{0,63}(?::i386)?$/;

/** Common LinuxGSM v26.6.0 dependencies (lgsm/data/ubuntu-24.04.csv and ubuntu-26.04.csv). */
export const LINUXGSM_BASE_APT_PACKAGES = [
  "bc",
  "binutils",
  "bsdmainutils",
  "bzip2",
  "ca-certificates",
  "cpio",
  "curl",
  "distro-info",
  "file",
  "gzip",
  "hostname",
  "jq",
  "netcat-openbsd",
  "pigz",
  "procps",
  "python3",
  "sudo",
  "tar",
  "tmux",
  "unzip",
  "util-linux",
  "uuid-runtime",
  "wget",
  "xz-utils",
] as const;

/**
 * The launchers of the LinuxGSM release OpsCrew installs whose `_default.cfg` has no `appid`: they
 * get no i386 libraries unless the game itself asks for one. A test in `@opscrew/iac-templates`
 * compares the list with the pinned release.
 */
export const LINUXGSM_WITHOUT_STEAM: ReadonlySet<string> = new Set([
  "bf1942server",
  "bfvserver",
  "cod2server",
  "cod4server",
  "codserver",
  "coduoserver",
  "codwawserver",
  "cswonserver",
  "etlserver",
  "fctrserver",
  "fivemserver",
  "hlwonserver",
  "hytserver",
  "luantiserver",
  "mcbserver",
  "mcserver",
  "mohaaserver",
  "mtaserver",
  "orarserver",
  "pmcserver",
  "q2server",
  "q3server",
  "qwserver",
  "rtcwserver",
  "sampserver",
  "sof2server",
  "ts3server",
  "ut2k4server",
  "ut3server",
  "ut99server",
  "utserver",
  "vintsserver",
  "vpmcserver",
  "wetserver",
  "wmcserver",
  "xntserver",
]);

function baseAptPackages(serverScript: string): string {
  // LinuxGSM downloads SteamCMD as the game user. Only its runtime libraries need root.
  const steamDependencies = LINUXGSM_WITHOUT_STEAM.has(serverScript)
    ? []
    : ["lib32gcc-s1", "lib32stdc++6", "libsdl2-2.0-0:i386"];
  return [...LINUXGSM_BASE_APT_PACKAGES, ...steamDependencies].join(" ");
}

const INSTALL_MODE = "auto-install-if-missing";
const INSTALL_TIMEOUT_MINUTES = 120;

// A failed auto-install can leave a populated serverfiles folder. Record only an
// unfinished first install outside the game user's control, so pre-existing games
// (including those from before this step existed) never need an adoption marker.
function pendingInstallPath(app: string): string {
  return `${LINUXGSM_ETC_DIR}/${app}.installing`;
}

/** Root-owned durable marker recording which migration id last seeded `<app>` (feature 092, B1). */
function seededMigrationPath(app: string): string {
  return `${LINUXGSM_ETC_DIR}/${app}.seeded`;
}

/** Probe without following links, sourcing game config, or printing any game files. */
const GAME_FILES_PROBE = `probe_game_files() {
  game_files=absent
  [ ! -L "$HOME_DIR" ] && [ ! -L "$HOME_DIR/serverfiles" ] || return 1
  if [ -e "$HOME_DIR/serverfiles" ]; then
    [ -d "$HOME_DIR/serverfiles" ] || return 1
    found=$(find "$HOME_DIR/serverfiles" -type f -size +0c -printf x -quit 2>/dev/null) || return 1
    if [ -n "$found" ]; then game_files=present; fi
  fi
}
game_ready() {
  [ ! -e "$PENDING_INSTALL" ] && [ ! -L "$PENDING_INSTALL" ] &&
    probe_game_files && [ "$game_files" = present ]
}`;

/** Maximum number of extra game-specific apt packages allowed in a host plan. */
export const MAX_LINUXGSM_APT_PACKAGES = 24;

/** Maximum length of a single console command line sent to tmux (matches ADR 0043). */
export const LINUXGSM_MAX_CONSOLE_BYTES = 256;

const LinuxGsmServerScriptSchema = z.string().regex(LINUXGSM_SERVER_SCRIPT_RE, {
  message: "must be a lowercase LinuxGSM script name such as valheimserver or cs2server",
});

const LinuxGsmUrlSchema = z
  .string()
  .regex(
    /^https:\/\/raw\.githubusercontent\.com\/GameServerManagers\/LinuxGSM\/[0-9a-f]{40}\/linuxgsm\.sh$/,
    {
      message: "must be a commit-pinned raw.githubusercontent.com GameServerManagers/LinuxGSM URL",
    },
  );

const AptPackageListSchema = z
  .string()
  .transform((raw) => (raw.trim() === "" ? [] : raw.trim().split(/\s+/)))
  .pipe(
    z
      .array(z.string().regex(APT_PACKAGE_RE, { message: "invalid Debian/Ubuntu package name" }))
      .max(MAX_LINUXGSM_APT_PACKAGES)
      .refine((pkgs) => new Set(pkgs).size === pkgs.length, {
        message: "aptPackages must not contain duplicates",
      }),
  );

/** Dedicated unprivileged Linux user for a bare-metal LinuxGSM app (max 32 chars). */
export function linuxGsmUser(app: string): string {
  AppNameSchema.parse(app);
  const direct = `gamesrv-${app}`;
  if (direct.length <= 32) return direct;
  return `gamesrv-${app.slice(0, 15)}-${sha256Hex(app).slice(0, 8)}`;
}

/** Home directory for a bare-metal LinuxGSM app: `/srv/gamesrv/<app>`. */
export function linuxGsmHomeDir(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_ROOT_DIR}/${app}`;
}

/** Private tmux socket directory inside the game home: `/srv/gamesrv/<app>/.tmux`. */
export function linuxGsmTmuxDir(app: string): string {
  return `${linuxGsmHomeDir(app)}/.tmux`;
}

/**
 * The empty environment file older versions created (`/etc/opscrew/gamesrv/<app>.env`). Nothing
 * reads it: install and removal delete it.
 */
export function linuxGsmEnvPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_ETC_DIR}/${app}.env`;
}

/** Systemd unit name for a bare-metal LinuxGSM app: `opscrew-gamesrv-<app>.service`. */
export function linuxGsmUnitName(app: string): string {
  AppNameSchema.parse(app);
  return `opscrew-gamesrv-${app}.service`;
}

/** Systemd unit path: `/etc/systemd/system/opscrew-gamesrv-<app>.service`. */
export function linuxGsmUnitPath(app: string): string {
  return `${LINUXGSM_SYSTEMD_DIR}/${linuxGsmUnitName(app)}`;
}

/** The native game agent's sudoers drop-in: `/etc/sudoers.d/opscrew-game-agent-<app>`. */
export function linuxGsmSudoersPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_SUDOERS_DIR}/opscrew-game-agent-${app}`;
}

/** The native game agent's stdin-only tmux console send helper: `/usr/local/libexec/opscrew-linuxgsm-send-<app>`. */
export function linuxGsmSendHelperPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-send-${app}`;
}

/** The native game agent's game-update helper: `/usr/local/libexec/opscrew-linuxgsm-update-<app>`. */
export function linuxGsmUpdateHelperPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-update-${app}`;
}

/** Root-owned read-only journal helper for `opscrew logs`: `/usr/local/libexec/opscrew-linuxgsm-journal-<app>`. */
export function linuxGsmJournalHelperPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-journal-${app}`;
}

/** The root-owned ports helper (feature 094): `/usr/local/libexec/opscrew-linuxgsm-ports-<app>`. */
export function linuxGsmPortsHelperPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-ports-${app}`;
}

/** LinuxGSM's config folder of the game: `/srv/gamesrv/<app>/lgsm/config-lgsm/<script>`. */
export function linuxGsmConfigDir(app: string, serverScript: string): string {
  LinuxGsmServerScriptSchema.parse(serverScript);
  return `${linuxGsmHomeDir(app)}/lgsm/config-lgsm/${serverScript}`;
}

/** Where the step reads and writes the game's ports. */
function portPaths(app: string, serverScript: string) {
  const dir = linuxGsmConfigDir(app, serverScript);
  return {
    config: `${dir}/${serverScript}.cfg`,
    secrets: `${dir}/secrets-${serverScript}.cfg`,
    helper: linuxGsmPortsHelperPath(app),
  };
}

/** Owner, group and mode (`uid:gid:mode`) of the journal helper and of its sudoers rule. */
export const JOURNAL_HELPER_STAT = "0:0:755";
export const JOURNAL_SUDOERS_STAT = "0:0:440";

/** Sudoers drop-in path for read-only journal access: `/etc/sudoers.d/opscrew-linuxgsm-journal-<app>`. */
export function linuxGsmJournalSudoersPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_SUDOERS_DIR}/opscrew-linuxgsm-journal-${app}`;
}

export interface LinuxGsmUnitInput {
  app: string;
  serverScript: string;
  memoryMb?: number | undefined;
  cpuQuotaPercent?: number | undefined;
  /**
   * Start the game after the private network's WireGuard interfaces (`wg-quick.target`), for a
   * game whose services run on another server (feature 093, D5). Ordering only: a failed network
   * never stops the game.
   */
  afterPrivateNetwork?: boolean | undefined;
  /** Run the approved start script first (issue #609, `start-script.ts`). */
  startScript?: boolean | undefined;
}

/** Renders the hardened systemd unit file for a bare-metal LinuxGSM game server. */
export function renderLinuxGsmUnit(input: LinuxGsmUnitInput): string {
  AppNameSchema.parse(input.app);
  LinuxGsmServerScriptSchema.parse(input.serverScript);
  const user = linuxGsmUser(input.app);
  const home = linuxGsmHomeDir(input.app);
  const tmuxDir = linuxGsmTmuxDir(input.app);
  const start =
    input.startScript === true ? startScriptUnitLines(input.app) : { before: [], writable: [] };
  const bedrock = bedrockPublicIpUnitLines(input.app, input.serverScript);
  const lines = [
    LINUXGSM_UNIT_HEADER,
    "[Unit]",
    `Description=OpsCrew LinuxGSM game server (${input.app}: ${input.serverScript})`,
    "After=network-online.target",
    "Wants=network-online.target",
    ...(input.afterPrivateNetwork === true
      ? ["Wants=wg-quick.target", "After=wg-quick.target"]
      : []),
    "",
    "[Service]",
    "Type=oneshot",
    "RemainAfterExit=yes",
    `User=${user}`,
    `Group=${user}`,
    `WorkingDirectory=${home}`,
    `Environment=TMUX_TMPDIR=${tmuxDir}`,
    ...start.before,
    ...bedrock.before,
    // tmux uses SHELL to launch the game: never the account's nologin shell.
    `ExecStart=/usr/bin/env SHELL=/bin/bash ${bedrock.execStartPrefix}${home}/${input.serverScript} start`,
    `ExecStop=/usr/bin/env SHELL=/bin/bash ${home}/${input.serverScript} stop`,
    "NoNewPrivileges=true",
    "ProtectSystem=strict",
    "ProtectHome=true",
    "PrivateTmp=true",
    `ReadWritePaths=${home}`,
    ...start.writable,
    "TasksMax=512",
  ];
  if (input.memoryMb !== undefined) {
    lines.push(`MemoryMax=${input.memoryMb}M`);
  }
  if (input.cpuQuotaPercent !== undefined) {
    lines.push(`CPUQuota=${input.cpuQuotaPercent}%`);
  }
  lines.push("", "[Install]", "WantedBy=multi-user.target", "");
  return lines.join("\n");
}

/**
 * Renders the root-owned stdin-only tmux console send helper (`0755`, `root:root`).
 * Reads one printable ASCII line (1..256 bytes, no control chars or newlines) from stdin, locates
 * LinuxGSM's named tmux socket under `$TMUX_TMPDIR/tmux-$(id -u)/`, and types the line literally
 * into the exact session's active pane via `tmux -S "$sock" send-keys -l`, then Enter.
 * With `capture` it prints the pane's last lines instead, each line the pane wrapped as one.
 */
export function renderLinuxGsmSendHelper(
  app: string,
  serverScript: string,
  capture = false,
): string {
  AppNameSchema.parse(app);
  LinuxGsmServerScriptSchema.parse(serverScript);
  const tmuxDir = linuxGsmTmuxDir(app);
  // Pane commands need the colon to treat the exact name as a session selector.
  const paneTarget = `=${serverScript}:`;
  return [
    "#!/bin/sh",
    "# Managed by OpsCrew (feature 082, ADR 0043). Do not edit by hand.",
    "set -eu",
    "LC_ALL=C",
    "export LC_ALL",
    `TMUX_TMPDIR=${tmuxDir}`,
    "export TMUX_TMPDIR",
    ...(capture
      ? []
      : [
          "IFS= read -r line || { echo 'Empty console command.' >&2; exit 2; }",
          `if [ "\${#line}" -eq 0 ] || [ "\${#line}" -gt ${LINUXGSM_MAX_CONSOLE_BYTES} ]; then`,
          `  echo "Console command must be 1..${LINUXGSM_MAX_CONSOLE_BYTES} characters." >&2`,
          "  exit 2",
          "fi",
          'case "$line" in',
          "  *[![:print:]]*) echo 'Console command must contain printable ASCII only.' >&2; exit 2 ;;",
          "esac",
        ]),
    'sock_dir="$TMUX_TMPDIR/tmux-$(id -u)"',
    'sock=""',
    `for candidate in "$sock_dir"/${serverScript}-*; do`,
    '  [ -S "$candidate" ] || continue',
    `  if /usr/bin/tmux -S "$candidate" has-session -t "=${serverScript}" 2>/dev/null; then`,
    '    sock="$candidate"',
    "    break",
    "  fi",
    "done",
    'if [ -z "$sock" ]; then',
    `  echo "LinuxGSM tmux session '${serverScript}' is not running." >&2`,
    "  exit 3",
    "fi",
    ...(capture
      ? [
          `text=$(/usr/bin/tmux -S "$sock" capture-pane -p -J -S -200 -t "${paneTarget}")`,
          // Read after the lines, so it is never too small for them.
          `history=$(/usr/bin/tmux -S "$sock" display-message -p -t "${paneTarget}" '#{history_size}')`,
          "# With more lines above them, the first can be the rest of a line the pane wrapped.",
          'if [ "${history:-0}" -gt 200 ]; then',
          "  printf '%s\\n' \"$text\" | /usr/bin/sed 1d",
          "else",
          "  printf '%s\\n' \"$text\"",
          "fi",
        ]
      : [
          `/usr/bin/tmux -S "$sock" send-keys -t "${paneTarget}" -l -- "$line"`,
          `/usr/bin/tmux -S "$sock" send-keys -t "${paneTarget}" Enter`,
        ]),
    "",
  ].join("\n");
}

/**
 * Renders the root-owned read-only journal helper (`0755`, `root:root`) that runs only
 * `/usr/bin/journalctl -u opscrew-gamesrv-<app>.service --utc --output=short-iso-precise --no-pager`
 * with strictly validated `-n <tail>`, optional `--since @<epoch>`, and optional `-f`.
 */
export function renderLinuxGsmJournalHelper(app: string): string {
  AppNameSchema.parse(app);
  const unit = linuxGsmUnitName(app);
  return [
    "#!/bin/sh",
    "# Managed by OpsCrew (feature 082, ADR 0043). Do not edit by hand.",
    "set -eu",
    'tail_arg=""',
    'since_arg=""',
    'follow_arg=""',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    "    -n)",
    "      [ \"$#\" -ge 2 ] || { echo 'Missing value for -n.' >&2; exit 2; }",
    '      case "$2" in',
    "        ''|0*|*[!0-9]*) echo 'Invalid -n value.' >&2; exit 2 ;;",
    "      esac",
    "      [ \"${#2}\" -le 5 ] || { echo 'Invalid -n value.' >&2; exit 2; }",
    '      tail_arg="$2"',
    "      shift 2",
    "      ;;",
    "    --since)",
    "      [ \"$#\" -ge 2 ] || { echo 'Missing value for --since.' >&2; exit 2; }",
    '      val="${2#@}"',
    '      if [ "$val" = "$2" ] || [ -z "$val" ]; then',
    "        echo 'Invalid --since value.' >&2; exit 2",
    "      fi",
    '      case "$val" in',
    "        *[!0-9]*) echo 'Invalid --since value.' >&2; exit 2 ;;",
    "      esac",
    "      [ \"${#val}\" -le 12 ] || { echo 'Invalid --since value.' >&2; exit 2; }",
    '      since_arg="$2"',
    "      shift 2",
    "      ;;",
    "    -f)",
    '      follow_arg="-f"',
    "      shift",
    "      ;;",
    "    *)",
    '      echo "Unsupported argument: $1" >&2',
    "      exit 2",
    "      ;;",
    "  esac",
    "done",
    `set -- -u ${unit} --utc --output=short-iso-precise --no-pager`,
    'if [ -n "$tail_arg" ]; then',
    '  set -- "$@" -n "$tail_arg"',
    "fi",
    'if [ -n "$since_arg" ]; then',
    '  set -- "$@" --since "$since_arg"',
    "fi",
    'if [ -n "$follow_arg" ]; then',
    '  set -- "$@" -f',
    "fi",
    'exec /usr/bin/journalctl "$@"',
    "",
  ].join("\n");
}

/**
 * Renders the sudoers drop-in (`0440`, `root:root`) letting `deploy` (or another validated user)
 * run only this app's read-only journal helper as root, without adding the user to `systemd-journal`.
 */
export function renderLinuxGsmJournalSudoers(app: string, user = "deploy"): string {
  AppNameSchema.parse(app);
  if (!LINUX_USER_RE.test(user)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid user "${user}".`);
  }
  return [
    "# Managed by OpsCrew (feature 082, ADR 0043). Do not edit by hand.",
    `${user} ALL=(root) NOPASSWD: ${linuxGsmJournalHelperPath(app)}`,
    "",
  ].join("\n");
}

/** The game a start script's helper is rendered for. */
function startScriptGame(app: string, serverScript: string): StartScriptGame {
  return { app, user: linuxGsmUser(app), home: linuxGsmHomeDir(app), serverScript };
}

/** Validated `linuxgsm` install step parameters (all bound into `hostPlanHash`). */
const LinuxGsmInstallParamsSchema = z
  .strictObject({
    app: AppNameSchema,
    serverScript: LinuxGsmServerScriptSchema,
    installMode: z.literal(INSTALL_MODE),
    baseAptPackages: z.string(),
    aptPackages: z.string(),
    memoryMb: z.number().int().min(256).max(262_144).optional(),
    cpuQuotaPercent: z.number().int().min(10).max(6400).optional(),
    afterPrivateNetwork: z.literal(true).optional(),
    linuxgsmUrl: LinuxGsmUrlSchema,
    linuxgsmSha256: Sha256Schema,
    unitSha256: Sha256Schema,
    journalHelperSha256: Sha256Schema,
    journalSudoersSha256: Sha256Schema,
    separateAgent: z.literal(true).optional(),
    seedFrom: z
      .string()
      .regex(GAME_MIGRATION_ID_RE, {
        message: "must be a migration id matching m-YYYYMMDD-<6 hex> such as m-20261217-1a2b3c",
      })
      .optional(),
    ...LINUXGSM_PORT_PARAMS,
    ...START_SCRIPT_PARAMS,
    /** The game's Steam login (#636): never its values, which follow on standard input. */
    steamLogin: SteamLoginParamSchema.optional(),
    /** The server makes the game's first password, in place of LinuxGSM's public one. */
    firstPassword: z.literal("written").optional(),
    ...BEDROCK_PUBLIC_IP_PARAMS,
  })
  .superRefine((p, ctx) => {
    checkLinuxGsmPortParams(p, ctx);
    const startIssue = startScriptParamsIssue(startScriptGame(p.app, p.serverScript), p);
    if (startIssue !== undefined) {
      ctx.addIssue({ code: "custom", path: ["startScript"], message: startIssue });
    }
    if (p.firstPassword !== undefined && !LINUXGSM_FIRST_PASSWORD_SETTINGS.has(p.serverScript)) {
      ctx.addIssue({
        code: "custom",
        path: ["firstPassword"],
        message: "is only for a game with a public first password",
      });
    }
    const bedrockIssue = bedrockPublicIpParamsIssue(
      { app: p.app, home: linuxGsmHomeDir(p.app), serverScript: p.serverScript },
      p,
    );
    if (bedrockIssue !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["bedrockPublicIpHelperSha256"],
        message: bedrockIssue,
      });
    }
    if (p.baseAptPackages !== baseAptPackages(p.serverScript)) {
      ctx.addIssue({
        code: "custom",
        path: ["baseAptPackages"],
        message: "baseAptPackages does not match the pinned LinuxGSM runtime dependencies",
      });
    }
    const parsedPkgs = AptPackageListSchema.safeParse(p.aptPackages);
    if (!parsedPkgs.success) {
      ctx.addIssue({
        code: "custom",
        path: ["aptPackages"],
        message: parsedPkgs.error.issues[0]?.message ?? "invalid aptPackages",
      });
    }
    const expectedUnit = sha256Hex(
      renderLinuxGsmUnit({
        app: p.app,
        serverScript: p.serverScript,
        memoryMb: p.memoryMb,
        cpuQuotaPercent: p.cpuQuotaPercent,
        afterPrivateNetwork: p.afterPrivateNetwork,
        startScript: p.startScript !== undefined,
      }),
    );
    if (p.unitSha256 !== expectedUnit) {
      ctx.addIssue({
        code: "custom",
        path: ["unitSha256"],
        message: "unitSha256 does not match rendered systemd unit",
      });
    }
    const expectedJournalHelper = sha256Hex(renderLinuxGsmJournalHelper(p.app));
    if (p.journalHelperSha256 !== expectedJournalHelper) {
      ctx.addIssue({
        code: "custom",
        path: ["journalHelperSha256"],
        message: "journalHelperSha256 does not match rendered journal helper",
      });
    }
    const expectedJournalSudoers = sha256Hex(renderLinuxGsmJournalSudoers(p.app));
    if (p.journalSudoersSha256 !== expectedJournalSudoers) {
      ctx.addIssue({
        code: "custom",
        path: ["journalSudoersSha256"],
        message: "journalSudoersSha256 does not match rendered journal sudoers file",
      });
    }
  });

/** Validated `linuxgsm` removal step parameters. */
const LinuxGsmRemoveParamsSchema = z.strictObject({
  app: AppNameSchema,
  remove: z.literal(true),
  purgeData: z.boolean().optional(),
  /** Ports another runtime of the app still serves (`2456/udp 2457/udp`): ufw keeps them. */
  retainPorts: z
    .string()
    .superRefine((text, ctx) => {
      const issue = retainPortsIssue(text);
      if (issue !== undefined) ctx.addIssue({ code: "custom", message: issue });
    })
    .optional(),
  /** The game's files stay, but not OpsCrew's Steam login in them (#636). */
  dropSteamLogin: z.literal(true).optional(),
});

/** `<uid>:<gid>` of the game user, as `id` prints them. */
const IdsSchema = z.string().regex(/^\d+:\d+$/);

/** `<uid>:<gid>:<mode>` of a path, as `stat -c '%u:%g:%a'` prints it. */
const StatSchema = z.string().regex(/^\d+:\d+:[0-7]{3,4}$/);

/** Observed read-only state of a bare-metal LinuxGSM installation on the host. */
export const LinuxGsmFactsSchema = z.strictObject({
  userPresent: z.boolean(),
  /** The game user's `<uid>:<gid>`, when it exists. */
  userIds: IdsSchema.optional(),
  homePresent: z.boolean(),
  /** The game home's `<uid>:<gid>:<mode>`, when it is a directory. */
  homeStat: StatSchema.optional(),
  tmuxDirPresent: z.boolean(),
  /** The tmux folder's `<uid>:<gid>:<mode>`, when it is a directory. */
  tmuxDirStat: StatSchema.optional(),
  /** The empty environment file older versions created is still there. */
  envPresent: z.boolean().optional(),
  linuxgsmSha256: Sha256Schema.optional(),
  serverScriptPresent: z.boolean(),
  gameFilesPresent: z.boolean().optional(),
  unitSha256: Sha256Schema.optional(),
  journalHelperSha256: Sha256Schema.optional(),
  journalSudoersSha256: Sha256Schema.optional(),
  /** `uid:gid:mode` of the journal helper (`0:0:755`) and its sudoers rule (`0:0:440`). */
  journalHelperStat: StatSchema.optional(),
  journalSudoersStat: StatSchema.optional(),
  unitActive: z.boolean(),
  unitEnabled: z.boolean().optional(),
  unitFailed: z.boolean().optional(),
  /** The unit or a drop-in of it changed on disk, and systemd still uses what it read before. */
  unitReloadDue: z.literal(true).optional(),
  nativeAgentPresent: z.boolean().optional(),
  /** The installed native agent's bounds have RCON (feature 091). */
  nativeAgentRcon: z.literal(true).optional(),
  nativeAgentSha256: Sha256Schema.optional(),
  sudoersSha256: Sha256Schema.optional(),
  updateHelperSha256: Sha256Schema.optional(),
  sendHelperSha256: Sha256Schema.optional(),
  ...LINUXGSM_PORT_FACTS,
  ...START_SCRIPT_FACTS,
  ...LINUXGSM_STEAM_FACTS,
  ...LINUXGSM_FIRST_PASSWORD_FACTS,
  ...BEDROCK_PUBLIC_IP_FACTS,
});
export type LinuxGsmFacts = z.infer<typeof LinuxGsmFactsSchema>;

/** Parses the key=value output of the `linuxgsm.inspect` read-only script. */
export function parseLinuxGsmFacts(stdout: string): LinuxGsmFacts {
  const map = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  const sha = (key: string): string | undefined => {
    const val = map.get(key) ?? "";
    return /^[0-9a-f]{64}$/.test(val) ? val : undefined;
  };
  const matching = (key: string, schema: z.ZodString): string | undefined => {
    const val = map.get(key);
    return val !== undefined && schema.safeParse(val).success ? val : undefined;
  };
  const optional = <T>(key: string, value: T | undefined) =>
    value === undefined ? {} : { [key]: value };
  return LinuxGsmFactsSchema.parse({
    userPresent: map.get("user") === "present",
    ...optional("userIds", matching("user_ids", IdsSchema)),
    homePresent: map.get("home") === "present",
    ...optional("homeStat", matching("home_stat", StatSchema)),
    tmuxDirPresent: map.get("tmux_dir") === "present",
    ...optional("tmuxDirStat", matching("tmux_dir_stat", StatSchema)),
    ...(map.has("env_file") ? { envPresent: map.get("env_file") === "present" } : {}),
    ...optional("linuxgsmSha256", sha("linuxgsm_sha256")),
    serverScriptPresent: map.get("server_script") === "present",
    gameFilesPresent: map.get("game_files") === "present",
    ...optional("unitSha256", sha("unit_sha256")),
    ...optional("journalHelperSha256", sha("journal_helper_sha256")),
    ...optional("journalSudoersSha256", sha("journal_sudoers_sha256")),
    ...optional("journalHelperStat", matching("journal_helper_stat", StatSchema)),
    ...optional("journalSudoersStat", matching("journal_sudoers_stat", StatSchema)),
    unitActive: map.get("unit_active") === "active",
    unitEnabled: map.get("unit_enabled") === "yes",
    unitFailed: map.get("unit_failed") === "yes",
    ...(map.get("unit_reload") === "due" ? { unitReloadDue: true as const } : {}),
    ...(map.get("native_agent") === "present" ? { nativeAgentPresent: true } : {}),
    ...(map.get("native_agent_rcon") === "yes" ? { nativeAgentRcon: true as const } : {}),
    ...optional("nativeAgentSha256", sha("native_agent_sha256")),
    ...optional("sudoersSha256", sha("sudoers_sha256")),
    ...optional("updateHelperSha256", sha("update_helper_sha256")),
    ...optional("sendHelperSha256", sha("send_helper_sha256")),
    ...parseLinuxGsmPortFacts(map),
    ...parseStartScriptFacts(map),
    ...parseSteamFacts(map),
    ...parseFirstPasswordFacts(map),
    ...parseBedrockPublicIpFacts(map),
  });
}

/**
 * `lgsm_sha` prints the SHA-256 of `linuxgsm.sh` in the game home, or nothing: the game user
 * hashes it, like every file in its home, as a regular file of at most 1 MiB and within 15
 * seconds, so the inspection around it always finishes within its minute. Any other file has no
 * hash, which the step repairs.
 */
const LGSM_SHA_FUNCTION = `lgsm_sha() {
  runuser -u "$GAME_USER" -- timeout -k 2s 15s /bin/sh -c '[ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %s "$1")" -le 1048576 ] || exit 1; exec sha256sum < "$1"' opscrew "$HOME_DIR/linuxgsm.sh" </dev/null 2>/dev/null | awk '{print $1}'
}`;

/** Whether systemd still uses an older unit or drop-ins than the files on disk. */
const RELOAD_DUE =
  '[ "$(systemctl show -p NeedDaemonReload --value "$UNIT_NAME" 2>/dev/null)" = yes ]';

/**
 * Read-only host inspection for a bare-metal LinuxGSM app. With `ports` (and `serverScript`) it
 * also reads, as the game user, whether the game's port block is in place, which managed settings
 * `secrets-<script>.cfg` assigns, and the installed ports helper's check mode on the file targets:
 * pass the same `ports` as to {@link planLinuxGsm}. `steamLogin` is the login of a game that needs
 * one (#636): it goes over standard input and is compared on the server, so the plan can say
 * whether it changed. `needed` without values only says whether OpsCrew wrote one.
 */
export async function inspectLinuxGsm(
  remote: RemoteExec,
  app: string,
  serverScript?: string,
  privilege: HostPrivilege = "root",
  rootImage?: string,
  ports?: DesiredLinuxGsmPorts,
  steamLogin?: SteamLogin | "needed",
): Promise<LinuxGsmFacts> {
  AppNameSchema.parse(app);
  if (serverScript !== undefined) LinuxGsmServerScriptSchema.parse(serverScript);
  if (ports !== undefined && serverScript === undefined) {
    throw new OpsCrewError("INVALID_INPUT", "Inspecting the game's ports needs its server script.");
  }
  const portParams: LinuxGsmPortParams =
    ports === undefined
      ? {}
      : {
          ...(ports.variables.length > 0
            ? { portVariables: portVariablesParam(ports.variables) }
            : {}),
          ...(ports.files.length > 0 ? { portFiles: portFilesParam(ports.files) } : {}),
        };
  const portInspection = linuxGsmPortInspection(
    portParams.portVariables !== undefined,
    portParams.portFiles !== undefined,
  );
  if (steamLogin !== undefined && serverScript === undefined) {
    throw new OpsCrewError("INVALID_INPUT", "Inspecting the Steam login needs the server script.");
  }
  const sentLogin = typeof steamLogin === "object" ? steamLogin : undefined;
  // Without the game (a removal) any login OpsCrew left counts; a game without one adds nothing.
  const steam =
    steamLogin !== undefined
      ? `\n${steamInspection(sentLogin !== undefined)}`
      : serverScript === undefined
        ? `\n${STEAM_ANY_INSPECTION}`
        : "";
  // A game with a public first password also says whether it still has it.
  const firstParams =
    serverScript === undefined
      ? {}
      : firstPasswordParams(linuxGsmConfigDir(app, serverScript), serverScript);
  const first = Object.keys(firstParams).length > 0 ? `\n${FIRST_PASSWORD_INSPECTION}` : "";
  const script = buildScript(
    "linuxgsm.inspect",
    {
      ...nativeAgentPaths(app),
      GAME_USER: linuxGsmUser(app),
      HOME_DIR: linuxGsmHomeDir(app),
      PENDING_INSTALL: pendingInstallPath(app),
      TMUX_DIR: linuxGsmTmuxDir(app),
      ENV_PATH: linuxGsmEnvPath(app),
      SCRIPT_PATH: serverScript === undefined ? "" : `${linuxGsmHomeDir(app)}/${serverScript}`,
      UNIT_NAME: linuxGsmUnitName(app),
      UNIT_PATH: linuxGsmUnitPath(app),
      JOURNAL_HELPER_PATH: linuxGsmJournalHelperPath(app),
      JOURNAL_SUDOERS_PATH: linuxGsmJournalSudoersPath(app),
      SUDOERS_PATH: linuxGsmSudoersPath(app),
      UPDATE_HELPER_PATH: linuxGsmUpdateHelperPath(app),
      SEND_HELPER_PATH: linuxGsmSendHelperPath(app),
      ...(serverScript === undefined
        ? {}
        : linuxGsmPortScriptParams(portParams, portPaths(app, serverScript))),
      PORTS_HELPER_PATH: linuxGsmPortsHelperPath(app),
      APP: app,
      EDGE_DIR,
      UFW_COMMENT: linuxGsmUfwComment(app),
      ADMIN_EDGE_COMMENT: adminEdgeUfwComment(app),
      ...startScriptPaths(app),
      ...(serverScript === undefined
        ? STEAM_MARKS
        : steamLogin === undefined
          ? {}
          : steamLoginScriptParams(linuxGsmConfigDir(app, serverScript), serverScript)),
      ...firstParams,
      ...bedrockPublicIpPaths(app),
    },
    `${GAME_FILES_PROBE}
${LGSM_SHA_FUNCTION}
${UFW_RULES_FUNCTION}
${ADMIN_EDGE_OWN_FUNCTION}
${ADMIN_EDGE_SITE_FUNCTIONS}
${portInspection}
game_ready && echo "game_files=present" || echo "game_files=absent"
if id -u "$GAME_USER" >/dev/null 2>&1; then
  echo "user=present"
  echo "user_ids=$(id -u "$GAME_USER"):$(id -g "$GAME_USER")"
  lgsm=$(lgsm_sha)
  [ -z "$lgsm" ] || echo "linuxgsm_sha256=$lgsm"
else
  echo "user=absent"
fi
if [ -d "$HOME_DIR" ] && [ ! -L "$HOME_DIR" ]; then
  echo "home=present"
  echo "home_stat=$(stat -c '%u:%g:%a' "$HOME_DIR")"
else
  echo "home=absent"
fi
if [ -d "$TMUX_DIR" ] && [ ! -L "$TMUX_DIR" ]; then
  echo "tmux_dir=present"
  echo "tmux_dir_stat=$(stat -c '%u:%g:%a' "$TMUX_DIR")"
else
  echo "tmux_dir=absent"
fi
[ -e "$ENV_PATH" ] || [ -L "$ENV_PATH" ] && echo "env_file=present" || echo "env_file=absent"
if [ -n "$SCRIPT_PATH" ] && [ -f "$SCRIPT_PATH" ] && [ -x "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ]; then
  echo "server_script=present"
else
  echo "server_script=absent"
fi
if [ -f "$UNIT_PATH" ] && [ ! -L "$UNIT_PATH" ]; then
  echo "unit_sha256=$(sha256sum "$UNIT_PATH" | awk '{print $1}')"
fi
if [ -f "$JOURNAL_HELPER_PATH" ] && [ ! -L "$JOURNAL_HELPER_PATH" ]; then
  echo "journal_helper_sha256=$(sha256sum "$JOURNAL_HELPER_PATH" | awk '{print $1}')"
  echo "journal_helper_stat=$(stat -c '%u:%g:%a' "$JOURNAL_HELPER_PATH")"
fi
if [ -f "$JOURNAL_SUDOERS_PATH" ] && [ ! -L "$JOURNAL_SUDOERS_PATH" ]; then
  echo "journal_sudoers_sha256=$(sha256sum "$JOURNAL_SUDOERS_PATH" | awk '{print $1}')"
  echo "journal_sudoers_stat=$(stat -c '%u:%g:%a' "$JOURNAL_SUDOERS_PATH")"
fi
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null; then
  echo "unit_active=active"
else
  echo "unit_active=inactive"
fi
systemctl is-enabled --quiet "$UNIT_NAME" 2>/dev/null && echo "unit_enabled=yes" || echo "unit_enabled=no"
systemctl is-failed --quiet "$UNIT_NAME" 2>/dev/null && echo "unit_failed=yes" || echo "unit_failed=no"
if ${RELOAD_DUE}; then echo "unit_reload=due"; fi
if [ -f "$SUDOERS_PATH" ] && [ ! -L "$SUDOERS_PATH" ]; then
  echo "sudoers_sha256=$(sha256sum "$SUDOERS_PATH" | awk '{print $1}')"
fi
if [ -f "$UPDATE_HELPER_PATH" ] && [ ! -L "$UPDATE_HELPER_PATH" ]; then
  echo "update_helper_sha256=$(sha256sum "$UPDATE_HELPER_PATH" | awk '{print $1}')"
fi
if [ -f "$SEND_HELPER_PATH" ] && [ ! -L "$SEND_HELPER_PATH" ]; then
  echo "send_helper_sha256=$(sha256sum "$SEND_HELPER_PATH" | awk '{print $1}')"
fi
if [ -f "$PORTS_HELPER_PATH" ] && [ ! -L "$PORTS_HELPER_PATH" ]; then
  echo "ports_helper_sha256=$(sha256sum "$PORTS_HELPER_PATH" | awk '{print $1}')"
  echo "ports_helper_stat=$(stat -c '%u:%g:%a' "$PORTS_HELPER_PATH")"
fi
if command -v ufw >/dev/null 2>&1; then
  echo "ufw_open=$(ufw_rules open)"
  echo "ufw_own=$(ufw_rules own)"
  echo "admin_edge_own=$(admin_edge_own | awk '{printf "%s:%s ", $2, $6}')"
fi
if admin_edge_sites_present; then echo "admin_edge_site=present"; else echo "admin_edge_site=absent"; fi
${INSPECT_START_SCRIPT}
${INSPECT_BEDROCK_PUBLIC_IP}
${nativeAgentProbe}${steam}${first}`,
  );
  const res = await readAsRoot(
    remote,
    privilege,
    rootImage,
    script,
    "OpsCrew could not inspect the bare-metal LinuxGSM setup on the server.",
    sentLogin === undefined ? undefined : `${sentLogin.user}\n${sentLogin.password}\n`,
  );
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not inspect the bare-metal LinuxGSM setup for "${app}".`,
    );
  }
  return parseLinuxGsmFacts(res.stdout);
}

/**
 * True when the server still has the app's LinuxGSM service or files an agent or older version
 * left beside it, its ports or start-script helper, or ufw rules under its own comment: what a removal stops and
 * deletes, the game's own files aside.
 */
export function linuxGsmInstalled(facts: LinuxGsmFacts): boolean {
  return (
    facts.unitActive ||
    facts.unitEnabled === true ||
    facts.unitSha256 !== undefined ||
    facts.journalHelperSha256 !== undefined ||
    facts.journalSudoersSha256 !== undefined ||
    facts.nativeAgentPresent === true ||
    facts.sudoersSha256 !== undefined ||
    facts.updateHelperSha256 !== undefined ||
    facts.sendHelperSha256 !== undefined ||
    facts.envPresent === true ||
    facts.portsHelperSha256 !== undefined ||
    facts.startScriptHelperSha256 !== undefined ||
    facts.bedrockPublicIpHelperSha256 !== undefined ||
    (facts.ufwOwn?.length ?? 0) > 0 ||
    (facts.adminEdgeOwn?.length ?? 0) > 0 ||
    facts.adminEdgeSite === true
  );
}

export type PlanLinuxGsmOptions =
  | {
      app: string;
      enabled: true;
      serverScript: string;
      aptPackages?: readonly string[] | undefined;
      memoryMb?: number | undefined;
      cpuQuotaPercent?: number | undefined;
      /** See {@link LinuxGsmUnitInput.afterPrivateNetwork}. */
      afterPrivateNetwork?: boolean | undefined;
      linuxgsmUrl: string;
      linuxgsmSha256: string;
      nativeAgent?: DesiredNativeAgent | undefined;
      /**
       * Optional migration id (`^m-[0-9]{8}-[0-9a-f]{6}$`) whose verified backup archive seeds
       * the native game home after the launcher is created and before the game-files probe
       * (feature 092, FR-9224, plan.md D7).
       */
      seedFrom?: string | undefined;
      /** The game's moved ports, written as the game user (feature 094, plan.md D4). */
      ports?: DesiredLinuxGsmPorts | undefined;
      /**
       * On a server OpsCrew created only: the game's public ports (`2466/udp`), which the step
       * allows in ufw under the game's own comment (plan.md D5, Q4). Pass an empty list there for
       * a game without public ports, so the step deletes the rules an earlier plan left.
       */
      ufwPublicPorts?: readonly string[] | undefined;
      /**
       * Public admin page TCP ports on a native LinuxGSM game host (feature 120 wave 2):
       * allowed in ufw ONLY from the `opscrew-edge-host` fixed-subnet Docker network (never the internet).
       */
      adminEdgePorts?: readonly number[] | undefined;
      /**
       * True when a companion public admin page still uses `/srv/edge/sites/<app>.*` even though no
       * native game page is public, so B3 cleanup removes only ufw rules and preserves site files.
       */
      keepAdminEdgeSite?: boolean | undefined;
      /** The repository's script that runs before each start (issue #609). */
      startScript?: DesiredStartScript | undefined;
      /** Steam gives the game's files only to an account that owns it (#636): the step has a login. */
      steamLogin?: true | undefined;
      current?: LinuxGsmFacts | undefined;
    }
  | {
      app: string;
      enabled: false;
      purgeData?: boolean | undefined;
      keepAgentBounds?: boolean | undefined;
      /** Ignored: a removal removes the unit whatever its ordering. */
      afterPrivateNetwork?: boolean | undefined;
      /**
       * The ports (`2456/udp`) another runtime of the app still serves, such as its Docker game
       * server after a game migration: the removal keeps their ufw rules (feature 094).
       */
      retainPorts?: readonly string[] | undefined;
      /** The game's files stay without OpsCrew's Steam login in them (#636). */
      dropSteamLogin?: boolean | undefined;
      current?: LinuxGsmFacts | undefined;
    };

/**
 * The `linuxgsm` step that closes the game's ports in ufw (the rules under its own comment, but
 * those of `retainPorts`), stops and removes the app's service, its unit, its ports helper and the
 * files an agent or older version left; with `purgeData` also the game user and its files.
 */
function removalStep(
  app: string,
  purgeData: boolean,
  state: HostStep["state"],
  scope: HostStep["scope"] = "app",
  retainPorts?: string,
  dropSteamLogin = false,
): HostStep {
  const home = linuxGsmHomeDir(app);
  return {
    id: "linuxgsm",
    title: `${
      purgeData
        ? `Stop and remove the bare-metal LinuxGSM game server of "${app}" with its user ${linuxGsmUser(app)} and its files in ${home}`
        : `Stop and remove the bare-metal LinuxGSM service of "${app}" (its files in ${home} stay${dropSteamLogin ? " without the game's Steam login, the one OpsCrew wrote and the one SteamCMD remembers" : ""})`
    }${retainPortsTitle(retainPorts)}`,
    state,
    scope,
    params: {
      app,
      remove: true,
      ...(purgeData ? { purgeData: true } : {}),
      ...(retainPorts === undefined ? {} : { retainPorts }),
      ...(dropSteamLogin && !purgeData ? { dropSteamLogin: true } : {}),
    },
  };
}

/** The app's bare-metal LinuxGSM installs the server has, from the host inspection. */
function installsOf(facts: HostFacts): NonNullable<HostFacts["linuxGsm"]> {
  return facts.linuxGsm ?? [];
}

/**
 * The teardown's removal of the app's bare-metal LinuxGSM game server: its ufw rules under its own
 * comment, its service, its journal helper and sudoers rule and an older version's environment
 * file, and with `purgeData` its user and files in `/srv/gamesrv/<app>`;
 * undefined when nothing of it is left to remove.
 */
export function linuxGsmTeardownStep(
  facts: HostFacts,
  app: string,
  purgeData: boolean,
): HostStep | undefined {
  const found = installsOf(facts).find((item) => item.app === app);
  const comment = linuxGsmUfwComment(app);
  const adminEdgeComment = adminEdgeUfwComment(app);
  // Test facts may leave the firewall out.
  const rules =
    facts.firewall?.ufwRules.some(
      (rule) => rule.comment === comment || rule.comment === adminEdgeComment,
    ) === true;
  const service = found?.unit === true || found?.env === true || found?.journal === true || rules;
  const data = found?.home === true || (facts.linuxGsmUsers ?? []).includes(linuxGsmUser(app));
  const login = found?.steam === true;
  if (!service && !(purgeData && data) && !(login && !purgeData)) return undefined;
  return removalStep(app, purgeData, "change", "app", undefined, login);
}

/**
 * An undo's removal of the bare-metal LinuxGSM services an app's teardown left (an older version's
 * teardown kept them running); the game files stay, as the data of an app removed without its
 * data does.
 */
export function linuxGsmUndoSteps(facts: HostFacts): HostStep[] {
  return installsOf(facts)
    .filter(
      (item) => item.unit || item.env === true || item.journal === true || item.steam === true,
    )
    .map((item) =>
      removalStep(item.app, false, "change", "shared", undefined, item.steam === true),
    );
}

/**
 * Whether the step has to replace the game's public first password. An `unclear` one blocks nothing:
 * provision's note and verify say what to look at.
 */
function firstPasswordDue(serverScript: string, current: LinuxGsmFacts | undefined): boolean {
  if (!LINUXGSM_FIRST_PASSWORD_SETTINGS.has(serverScript)) return false;
  const state = current?.firstPassword;
  return state === undefined || state === "preset" || state === "empty" || state === "absent";
}

/**
 * Builds a deterministic, hash-bindable {@link HostPlan} to install, update, or remove a
 * bare-metal LinuxGSM game server on a Linux host.
 */
export function planLinuxGsm(options: PlanLinuxGsmOptions): HostPlan {
  AppNameSchema.parse(options.app);
  const current = options.current;
  // The native agent's files, or the sudoers rules an older version installed, go with their own step.
  const removeAgent = current?.nativeAgentPresent === true || current?.sudoersSha256 !== undefined;
  if (!options.enabled) {
    const cur = options.current;
    const dropLogin = options.dropSteamLogin === true && options.purgeData !== true;
    const alreadyGone =
      !dropLogin &&
      cur !== undefined &&
      !linuxGsmInstalled(cur) &&
      (!options.purgeData || (!cur.homePresent && !cur.userPresent));
    const step = removalStep(
      options.app,
      options.purgeData === true,
      alreadyGone ? "in-place" : "change",
      "app",
      retainPortsParam(options.retainPorts),
      dropLogin,
    );
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: options.app,
      findings: [],
      steps: removeAgent
        ? [nativeAgentRemovalStep(options.app, options.keepAgentBounds), step]
        : [step],
    };
  }

  const extraPkgs = options.aptPackages ?? [];
  const unitText = renderLinuxGsmUnit({
    app: options.app,
    serverScript: options.serverScript,
    memoryMb: options.memoryMb,
    cpuQuotaPercent: options.cpuQuotaPercent,
    afterPrivateNetwork: options.afterPrivateNetwork,
    startScript: options.startScript !== undefined,
  });
  const unitSha256 = sha256Hex(unitText);
  const journalHelperSha256 = sha256Hex(renderLinuxGsmJournalHelper(options.app));
  const journalSudoersSha256 = sha256Hex(renderLinuxGsmJournalSudoers(options.app));

  const rawParams = {
    app: options.app,
    ...(options.nativeAgent || removeAgent ? { separateAgent: true } : {}),
    serverScript: options.serverScript,
    installMode: INSTALL_MODE,
    baseAptPackages: baseAptPackages(options.serverScript),
    aptPackages: extraPkgs.join(" "),
    ...(options.memoryMb === undefined ? {} : { memoryMb: options.memoryMb }),
    ...(options.cpuQuotaPercent === undefined ? {} : { cpuQuotaPercent: options.cpuQuotaPercent }),
    ...(options.afterPrivateNetwork === true ? { afterPrivateNetwork: true } : {}),
    linuxgsmUrl: options.linuxgsmUrl,
    linuxgsmSha256: options.linuxgsmSha256,
    unitSha256,
    journalHelperSha256,
    journalSudoersSha256,
    ...(options.seedFrom === undefined ? {} : { seedFrom: options.seedFrom }),
    // Ports and created-server ufw rules (feature 094): none without them.
    ...linuxGsmPortParams({
      app: options.app,
      ports: options.ports,
      ufwPublicPorts: options.ufwPublicPorts,
      ufwOwn: current?.ufwOwn,
      adminEdgePorts: options.adminEdgePorts,
      adminEdgeOwn: current?.adminEdgeOwn,
      adminEdgeSite: current?.adminEdgeSite,
      keepAdminEdgeSite: options.keepAdminEdgeSite,
      // The agent's step installs Node.js after this one: only one already there brings it.
      agentBringsNodejs: options.nativeAgent !== undefined && current?.nativeAgentPresent === true,
    }),
    ...startScriptParams(
      startScriptGame(options.app, options.serverScript),
      options.startScript,
      current,
    ),
    ...(options.steamLogin === true
      ? {
          // "present" is a look without the values (drift): whether they changed isn't known.
          steamLogin:
            current?.steamLogin === "same" || current?.steamLogin === "present"
              ? "kept"
              : "written",
        }
      : {}),
    ...(firstPasswordDue(options.serverScript, current) ? { firstPassword: "written" } : {}),
    ...bedrockPublicIpParams(options.app, linuxGsmHomeDir(options.app), options.serverScript),
  };

  const parsed = LinuxGsmInstallParamsSchema.safeParse(rawParams);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid bare-metal LinuxGSM host plan parameters (${issue?.path.join(".") || "linuxgsm"}: ${issue?.message ?? "invalid"}).`,
    );
  }

  const cur = options.current;
  const ports = linuxGsmPortState(parsed.data, cur);
  const findings = linuxGsmPortFindings(parsed.data, cur, {
    serverScript: options.serverScript,
    configDir: linuxGsmConfigDir(options.app, options.serverScript),
    serverfiles: `${linuxGsmHomeDir(options.app)}/serverfiles`,
  });
  // The same checks as the step's check script: owners and modes included.
  const inPlace =
    ports.inPlace &&
    startScriptInPlace(parsed.data, cur) &&
    parsed.data.steamLogin !== "written" &&
    parsed.data.firstPassword === undefined &&
    bedrockPublicIpInPlace(parsed.data, cur) &&
    cur?.userPresent === true &&
    cur.userIds !== undefined &&
    cur.homeStat === `${cur.userIds}:750` &&
    cur.tmuxDirStat === `${cur.userIds}:700` &&
    cur.envPresent !== true &&
    cur.serverScriptPresent &&
    cur.gameFilesPresent === true &&
    cur.unitEnabled === true &&
    cur.unitFailed === false &&
    cur.unitReloadDue !== true &&
    cur.linuxgsmSha256 === parsed.data.linuxgsmSha256 &&
    cur.unitSha256 === parsed.data.unitSha256 &&
    cur.journalHelperSha256 === parsed.data.journalHelperSha256 &&
    cur.journalSudoersSha256 === parsed.data.journalSudoersSha256 &&
    cur.journalHelperStat === JOURNAL_HELPER_STAT &&
    cur.journalSudoersStat === JOURNAL_SUDOERS_STAT &&
    (parsed.data.separateAgent === true ||
      (cur.sudoersSha256 === undefined &&
        cur.updateHelperSha256 === undefined &&
        cur.sendHelperSha256 === undefined));

  // An installed game stops for a changed port (Q10); a new one gets its ports before it starts.
  const installed = cur?.gameFilesPresent === true;
  const restart = ports.portsChange && installed;
  const nodejs = parsed.data.installNodejs === true ? " and nodejs" : "";
  const portWords = linuxGsmPortTitle(
    parsed.data,
    linuxGsmUser(options.app),
    options.serverScript,
    restart,
  );
  // The plan says that the login is written, never what it is.
  const steamTitle =
    parsed.data.steamLogin === "written"
      ? `, write the game's Steam login to ${linuxGsmConfigDir(options.app, options.serverScript)}/secrets-${options.serverScript}.cfg (only ${linuxGsmUser(options.app)} can read it)`
      : "";
  const firstSetting = LINUXGSM_FIRST_PASSWORD_SETTINGS.get(options.serverScript);
  const firstTitle =
    parsed.data.firstPassword === undefined
      ? ""
      : `, have the server make a random ${firstSetting} in ${linuxGsmConfigDir(options.app, options.serverScript)}/secrets-${options.serverScript}.cfg if the game still has LinuxGSM's public one or none (only ${linuxGsmUser(options.app)} and root can read it${installed ? "; a running game restarts" : ""})`;
  const restarts = restart || (parsed.data.firstPassword !== undefined && installed);
  // A migration's verified backup seeds the game files instead of LinuxGSM's auto-install (092).
  const gameFiles =
    parsed.data.seedFrom === undefined
      ? `run ${options.serverScript} auto-install if game files are missing or unfinished (accepts any applicable game EULA)`
      : `seed its game files from migration ${parsed.data.seedFrom} (verified against its backup SHA-256 and manifest)`;
  const step: HostStep = {
    id: "linuxgsm",
    title: inPlace
      ? `Keep bare-metal LinuxGSM runtime (${options.serverScript}) for "${options.app}"`
      : `Install bare-metal LinuxGSM and dependencies (including sudo${nodejs}) for "${options.app}", ${gameFiles}, install a read-only journal helper that deploy may run through sudo${portWords}${startScriptTitle(parsed.data, linuxGsmUser(options.app))}${bedrockPublicIpTitle(parsed.data)}${steamTitle}${firstTitle}, then enable and start the service${
          parsed.data.afterPrivateNetwork === true
            ? restarts
              ? ", which starts after the private network"
              : ", which starts after the private network (a running game isn't restarted: systemd only reloads its unit)"
            : ""
        }`,
    state: findings.length > 0 ? "blocked" : inPlace ? "in-place" : "change",
    scope: "app",
    ...(findings[0] === undefined ? {} : { reason: findings[0].message }),
    params: parsed.data,
  };

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings,
    steps: options.nativeAgent
      ? [
          step,
          nativeAgentInstallStep(
            options.app,
            options.serverScript,
            options.nativeAgent,
            current?.nativeAgentSha256,
          ),
        ]
      : removeAgent
        ? [nativeAgentRemovalStep(options.app), step]
        : [step],
  };
}

/**
 * Fixed check, apply, and verify root shell scripts for the `linuxgsm` host step (ADR 0043).
 * Always runs as `root` (never in `LOGIN_STEPS`).
 */
export function linuxGsmStepScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) {
    const parsed = LinuxGsmRemoveParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The host plan\'s "linuxgsm" removal step is invalid.',
      );
    }
    const app = parsed.data.app;
    const purge = parsed.data.purgeData === true ? "1" : "0";
    // Empty without a login to take out, so other removals keep their scripts.
    const login = parsed.data.dropSteamLogin === true;
    const steam = login
      ? {
          functions: `${STEAM_REMOVAL.functions}\n`,
          gone: " && ! steam_there",
          apply: `\n# The game's files stay, but not the Steam login in them.\n${STEAM_REMOVAL.apply}`,
          verify: `\n${STEAM_REMOVAL.verify}`,
        }
      : { functions: "", gone: "", apply: "", verify: "" };
    const scriptParams = {
      ROOT_DIR: LINUXGSM_ROOT_DIR,
      ETC_DIR: LINUXGSM_ETC_DIR,
      GAME_USER: linuxGsmUser(app),
      HOME_DIR: linuxGsmHomeDir(app),
      PENDING_INSTALL: pendingInstallPath(app),
      ENV_PATH: linuxGsmEnvPath(app),
      UNIT_NAME: linuxGsmUnitName(app),
      UNIT_PATH: linuxGsmUnitPath(app),
      JOURNAL_HELPER_PATH: linuxGsmJournalHelperPath(app),
      JOURNAL_SUDOERS_PATH: linuxGsmJournalSudoersPath(app),
      SUDOERS_PATH: linuxGsmSudoersPath(app),
      UPDATE_HELPER_PATH: linuxGsmUpdateHelperPath(app),
      SEND_HELPER_PATH: linuxGsmSendHelperPath(app),
      PORTS_HELPER_PATH: linuxGsmPortsHelperPath(app),
      APP: app,
      EDGE_DIR,
      UFW_COMMENT: linuxGsmUfwComment(app),
      ADMIN_EDGE_COMMENT: adminEdgeUfwComment(app),
      ...startScriptPaths(app),
      ...bedrockPublicIpPaths(app),
      PURGE_DATA: purge,
      ...(login ? { ...STEAM_MARKS, UPDATE_UNIT: `opscrew-game-update-${app}.service` } : {}),
    };
    return {
      check: buildScript(
        "linuxgsm.remove.check",
        scriptParams,
        `${UFW_RULES_FUNCTION}
${ADMIN_EDGE_OWN_FUNCTION}
${ADMIN_EDGE_SITE_FUNCTIONS}
${steam.functions}if ! systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null && [ ! -e "$UNIT_PATH" ] && ! ${restoreGuardThere(linuxGsmUnitPath(app))} && [ ! -e "$JOURNAL_HELPER_PATH" ] && [ ! -e "$JOURNAL_SUDOERS_PATH" ] && [ ! -e "$SUDOERS_PATH" ] && [ ! -e "$UPDATE_HELPER_PATH" ] && [ ! -e "$SEND_HELPER_PATH" ] && [ ! -e "$PORTS_HELPER_PATH" ] && [ ! -e "$START_HELPER" ] && [ ! -e "$START_STATE" ] && [ ! -e "$BEDROCK_IP_HELPER" ] && [ ! -e "$ENV_PATH" ] && [ -z "$(ufw_rules own)" ] && [ -z "$(admin_edge_own)" ] && ! admin_edge_sites_present${steam.gone}; then
  if [ "$PURGE_DATA" != "1" ] || { [ ! -e "$HOME_DIR" ] && ! id -u "$GAME_USER" >/dev/null 2>&1; }; then
    echo state=in-place
    exit 0
  fi
fi
echo state=change`,
      ),
      apply: buildScript(
        "linuxgsm.remove.apply",
        // The ports to keep, only with them: a removal without them keeps its scripts.
        { ...scriptParams, ...retainPortsScriptParams(parsed.data.retainPorts) },
        `${FAIL_FUNCTION}
${UFW_RULES_FUNCTION}
${ADMIN_EDGE_OWN_FUNCTION}
${ADMIN_EDGE_SITE_FUNCTIONS}
${steam.functions}# The game's ports close first, so a removal that stops halfway is planned again: only the rules
# under its own comment, never another game's or another comment's (feature 094, FR-9417).
${linuxGsmUfwRemoval(parsed.data.retainPorts !== undefined)}
${LINUXGSM_ADMIN_EDGE_UFW_REMOVAL}
admin_edge_remove_sites
if command -v systemctl >/dev/null 2>&1; then
  systemctl disable "$UNIT_NAME" >/dev/null 2>&1 || true
  systemctl stop "$UNIT_NAME" >/dev/null 2>&1 || true
  ! systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null ||
    fail "The service $UNIT_NAME still runs. Stop it (systemctl stop $UNIT_NAME), then run the command again."
fi
# The ports helper, the agent files and the empty environment file of older versions go too.
rm -f "$UNIT_PATH" "$JOURNAL_HELPER_PATH" "$JOURNAL_SUDOERS_PATH" "$SUDOERS_PATH" "$UPDATE_HELPER_PATH" "$SEND_HELPER_PATH" "$PORTS_HELPER_PATH" "$BEDROCK_IP_HELPER" "$ENV_PATH"
${REMOVE_START_SCRIPT}# So does the drop-in a restore left beside the unit, with its folder when nothing else is there.
${removeRestoreGuard(linuxGsmUnitPath(app))}
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
if [ "$PURGE_DATA" = "1" ]; then
  [ ! -L "$ROOT_DIR" ] || fail "$ROOT_DIR must not be a symlink."
  [ ! -L "$HOME_DIR" ] || fail "$HOME_DIR must not be a symlink."
  if id -u "$GAME_USER" >/dev/null 2>&1; then
    # userdel refuses a user whose processes still run, such as a game started by hand.
    pkill -KILL -u "$GAME_USER" >/dev/null 2>&1 || true
    tries=0
    while pgrep -u "$GAME_USER" >/dev/null 2>&1; do
      tries=$((tries + 1))
      [ "$tries" -le 10 ] || fail "Processes of $GAME_USER still run. Stop them (see ps -u $GAME_USER), then run the command again."
      sleep 1
    done
    # Its scheduled jobs and its files outside its home go too, never through a link.
    crontab -r -u "$GAME_USER" >/dev/null 2>&1 || true
    for dir in /tmp /var/tmp /dev/shm; do
      [ -d "$dir" ] || continue
      find "$dir" -xdev -user "$GAME_USER" -delete >/dev/null 2>&1 || true
    done
  fi
  # rm skips a disk mounted in the game folder (or the folder itself when it is one), and says so.
  rm -rf --one-file-system "$HOME_DIR" ||
    fail "Could not delete all of $HOME_DIR: a disk is mounted in it. Unmount it, then run the command again."
  rm -f "$PENDING_INSTALL"
  if id -u "$GAME_USER" >/dev/null 2>&1; then
    userdel "$GAME_USER" >/dev/null 2>&1 ||
      fail "Could not delete the user $GAME_USER. Check that none of its processes run (ps -u $GAME_USER), then run the command again."
  fi
  rmdir "$ROOT_DIR" "$ETC_DIR" >/dev/null 2>&1 || true
fi${steam.apply}`,
      ),
      verify: buildScript(
        "linuxgsm.remove.verify",
        { ...scriptParams, ...retainPortsScriptParams(parsed.data.retainPorts) },
        `${FAIL_FUNCTION}
${UFW_RULES_FUNCTION}
${ADMIN_EDGE_OWN_FUNCTION}
${ADMIN_EDGE_SITE_FUNCTIONS}
${steam.functions}${linuxGsmUfwVerify(parsed.data.retainPorts !== undefined)}
${LINUXGSM_ADMIN_EDGE_UFW_VERIFY}
${LINUXGSM_ADMIN_EDGE_SITE_VERIFY}
[ ! -e "$PORTS_HELPER_PATH" ] || fail "Ports helper $PORTS_HELPER_PATH still exists." 5
[ ! -e "$START_HELPER" ] && [ ! -e "$START_STATE" ] || fail "The start script's helper $START_HELPER or its folder $START_STATE still exists." 5
[ ! -e "$BEDROCK_IP_HELPER" ] || fail "Bedrock public-IP helper $BEDROCK_IP_HELPER still exists." 5
! systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null || fail "Service $UNIT_NAME still runs." 5
[ ! -e "$UNIT_PATH" ] || fail "Systemd unit $UNIT_PATH still exists." 5
${verifyNoRestoreGuard(linuxGsmUnitPath(app))}
[ ! -e "$JOURNAL_HELPER_PATH" ] || fail "Journal helper $JOURNAL_HELPER_PATH still exists." 5
[ ! -e "$JOURNAL_SUDOERS_PATH" ] || fail "Journal sudoers file $JOURNAL_SUDOERS_PATH still exists." 5
[ ! -e "$SUDOERS_PATH" ] || fail "Sudoers file $SUDOERS_PATH still exists." 5
[ ! -e "$UPDATE_HELPER_PATH" ] || fail "Update helper $UPDATE_HELPER_PATH still exists." 5
[ ! -e "$SEND_HELPER_PATH" ] || fail "Send helper $SEND_HELPER_PATH still exists." 5
[ ! -e "$ENV_PATH" ] || fail "Environment file $ENV_PATH still exists." 5
if [ "$PURGE_DATA" = "1" ]; then
  [ ! -e "$HOME_DIR" ] || fail "Game directory $HOME_DIR still exists after purge." 5
  ! id -u "$GAME_USER" >/dev/null 2>&1 || fail "User $GAME_USER still exists after purge." 5
fi${steam.verify}`,
      ),
      doing: `removing bare-metal LinuxGSM runtime for ${app}`,
      timeoutMs: 120_000,
    };
  }

  const parsed = LinuxGsmInstallParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "linuxgsm" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
    );
  }

  const data = parsed.data;
  const extraPkgs = data.aptPackages.trim() === "" ? [] : data.aptPackages.trim().split(/\s+/);
  const allPkgs = Array.from(
    new Set([
      ...data.baseAptPackages.split(" "),
      ...extraPkgs,
      ...(data.installNodejs === true ? ["nodejs"] : []),
    ]),
  );
  const needsI386 = allPkgs.some((pkg) => pkg.endsWith(":i386"));

  const unitText = renderLinuxGsmUnit({
    app: data.app,
    serverScript: data.serverScript,
    memoryMb: data.memoryMb,
    cpuQuotaPercent: data.cpuQuotaPercent,
    afterPrivateNetwork: data.afterPrivateNetwork,
    startScript: data.startScript !== undefined,
  });
  const journalHelperText = renderLinuxGsmJournalHelper(data.app);
  const journalSudoersText = renderLinuxGsmJournalSudoers(data.app);

  const homeDir = linuxGsmHomeDir(data.app);
  const seedFrom = data.seedFrom;
  const scriptParams = {
    APP: data.app,
    ROOT_DIR: LINUXGSM_ROOT_DIR,
    ETC_DIR: LINUXGSM_ETC_DIR,
    GAME_USER: linuxGsmUser(data.app),
    HOME_DIR: homeDir,
    PENDING_INSTALL: pendingInstallPath(data.app),
    TMUX_DIR: linuxGsmTmuxDir(data.app),
    ENV_PATH: linuxGsmEnvPath(data.app),
    SERVER_SCRIPT: data.serverScript,
    SCRIPT_PATH: `${homeDir}/${data.serverScript}`,
    APT_PACKAGES: allPkgs.join(" "),
    NEEDS_I386: needsI386 ? "1" : "0",
    LINUXGSM_URL: data.linuxgsmUrl,
    LINUXGSM_SHA: data.linuxgsmSha256,
    UNIT_NAME: linuxGsmUnitName(data.app),
    UNIT_PATH: linuxGsmUnitPath(data.app),
    UNIT_SHA: data.unitSha256,
    UNIT_B64: Buffer.from(unitText, "utf8").toString("base64"),
    JOURNAL_HELPER_PATH: linuxGsmJournalHelperPath(data.app),
    JOURNAL_HELPER_SHA: data.journalHelperSha256,
    JOURNAL_HELPER_B64: Buffer.from(journalHelperText, "utf8").toString("base64"),
    LIBEXEC_DIR: LINUXGSM_LIBEXEC_DIR,
    SUDOERS_DIR: LINUXGSM_SUDOERS_DIR,
    JOURNAL_SUDOERS_PATH: linuxGsmJournalSudoersPath(data.app),
    JOURNAL_SUDOERS_SHA: data.journalSudoersSha256,
    JOURNAL_SUDOERS_B64: Buffer.from(journalSudoersText, "utf8").toString("base64"),
    SEPARATE_AGENT: data.separateAgent ? "1" : "0",
    SUDOERS_PATH: linuxGsmSudoersPath(data.app),
    UPDATE_HELPER_PATH: linuxGsmUpdateHelperPath(data.app),
    SEND_HELPER_PATH: linuxGsmSendHelperPath(data.app),
    ...linuxGsmPortScriptParams(data, portPaths(data.app, data.serverScript)),
    ...startScriptVariables(data.app, data),
    ...(data.steamLogin === undefined
      ? {}
      : steamLoginScriptParams(linuxGsmConfigDir(data.app, data.serverScript), data.serverScript)),
    ...(data.firstPassword === undefined
      ? {}
      : firstPasswordParams(linuxGsmConfigDir(data.app, data.serverScript), data.serverScript)),
    ...bedrockPublicIpVariables(data.app, homeDir, data),
  };
  // Empty for a game without a Steam login, whose scripts stay as they were.
  const steam = data.steamLogin !== undefined;
  const steamWrites = data.steamLogin === "written";
  const steamFunctions = steam ? `${STEAM_FUNCTIONS}\n` : "";
  // Empty for every plan that makes no first password.
  const first = data.firstPassword !== undefined;
  const firstFunctions = first ? `${FIRST_PASSWORD_FUNCTIONS}\n` : "";
  // Empty for a plan without ports and public ports, whose scripts stay as they were.
  const ports = linuxGsmPortScripts(data);
  // So is this one without a start script.
  // The helper and its folder come before the unit that needs them, and go once systemd has read the
  // unit without them: a step cut off in between never leaves a unit that can't start.
  const start = startScriptLines(startScriptGame(data.app, data.serverScript), data);
  const bedrock = bedrockPublicIpLines(data);

  const checkAndVerifyParams =
    seedFrom === undefined
      ? scriptParams
      : {
          ...scriptParams,
          MIGRATION_ID: seedFrom,
          SEEDED_MARKER: seededMigrationPath(data.app),
        };

  const applyScriptParams =
    seedFrom === undefined
      ? scriptParams
      : {
          ...scriptParams,
          MIGRATION_ID: seedFrom,
          SEEDED_MARKER: seededMigrationPath(data.app),
          MIGRATIONS_ROOT: GAME_MIGRATE_ROOT_DIR,
          MIGRATIONS_APP_DIR: gameMigrateAppDir(data.app),
          MOVE_DIR: gameMigrateDir(data.app, seedFrom),
          LOCK_FILE: gameMigrateLockPath(data.app, seedFrom),
          STATE_FILE: gameMigrateStatePath(data.app, seedFrom),
          ARCHIVE_FILE: gameMigrateArchivePath(data.app, seedFrom),
          ARCHIVE_SHA_FILE: gameMigrateArchiveShaPath(data.app, seedFrom),
          MANIFEST_FILE: gameMigrateManifestPath(data.app, seedFrom),
          FROM_RUNTIME: "docker",
          TO_RUNTIME: "linuxgsm",
          OLD_HOME: DOCKER_LINUXGSM_HOME,
          NEW_HOME: homeDir,
        };

  const seedArchiveManifestCheck = `check_archive_matches_manifest() {
  _cm_archive=$1
  _cm_manifest=$2
  _cm_t1=$(umask 077; mktemp "$MOVE_DIR/.tarlist.XXXXXX")
  _cm_t2=$(umask 077; mktemp "$MOVE_DIR/.mflist.XXXXXX")
  _cm_ok=0
  if tar --quoting-style=literal -tf "$_cm_archive" 2>/dev/null | sed 's|/$||' | LC_ALL=C sort > "$_cm_t1" &&
    awk '
      function unesc(s,    i, c, n, out) {
        out = ""; n = length(s)
        for (i = 1; i <= n; i++) {
          c = substr(s, i, 1)
          if (c == "\\\\" && i < n) { i++; out = out substr(s, i, 1) }
          else out = out c
        }
        return out
      }
      /^[[:space:]]*\\{"kind":/ {
        p = index($0, "\\"path\\":\\"")
        if (p == 0) exit 1
        rest = substr($0, p + 8)
        esc = 0
        for (i = 1; i <= length(rest); i++) {
          c = substr(rest, i, 1)
          if (esc) { esc = 0; continue }
          if (c == "\\\\") { esc = 1; continue }
          if (c == "\\"") { print unesc(substr(rest, 1, i - 1)); break }
        }
      }' "$_cm_manifest" | LC_ALL=C sort > "$_cm_t2" &&
    [ -s "$_cm_t1" ] && cmp -s "$_cm_t1" "$_cm_t2"; then
    _cm_ok=1
  fi
  rm -f "$_cm_t1" "$_cm_t2"
  [ "$_cm_ok" -eq 1 ]
}
check_docker_containers_for_seed() {
  if command -v docker >/dev/null 2>&1; then
    containers=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=app" --format '{{.ID}} {{.State}}' 2>/dev/null) ||
      fail "Could not check Docker containers for $APP. Check the Docker daemon and retry."
    non_created=$(printf '%s\\n' "$containers" | awk 'NF > 0 && $2 != "created" { print $1 }')
    [ -z "$non_created" ] || fail "A Docker app container for $APP is still active or was started (not a held created container). Stop and hold the Docker game with opscrew game migrate before seeding native LinuxGSM."
  fi
}`;

  const seedHelpersHeader =
    seedFrom === undefined
      ? ""
      : `\n${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}\n${GAME_MIGRATE_SEED_HELPERS}\n${seedArchiveManifestCheck}`;

  const dockerContainerCheck =
    seedFrom === undefined
      ? `# A stopped Compose container can also regain the game ports on the next restart.
if command -v docker >/dev/null 2>&1; then
  containers=$(docker ps -aq --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=app" 2>/dev/null) ||
    fail "Could not check Docker containers for $APP. Check the Docker daemon and retry."
  [ -z "$containers" ] || fail "A Docker app container still exists for $APP. Run opscrew game migrate to move the world to native LinuxGSM, or set game.runtime back to docker in opscrew/declared.yaml and run opscrew design again."
fi`
      : `# With seedFrom, a created, never-started app container from a held deploy is allowed;
# any running or previously started container must be stopped and held first.
[ ! -L "$SEEDED_MARKER" ] || fail "$SEEDED_MARKER must not be a symlink."
check_docker_containers_for_seed
for _gm_p in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR"; do
  check_no_link "$_gm_p"
done
[ -d "$MOVE_DIR" ] || fail "Migration backup folder $MOVE_DIR is missing. Run the backup step first."
# Fail fast if another migration run holds the lock, then release fd 9 before apt/curl.
( acquire_move_lock )`;

  // For a game with a Steam login, what Steam says ends the install with a message of its own.
  const autoInstall = steam
    ? `    runuser -u "$GAME_USER" -- /bin/sh -c ${shellQuote(steamInstallCommand(INSTALL_TIMEOUT_MINUTES))} opscrew "$HOME_DIR" "$SERVER_SCRIPT" "$TMUX_DIR" 9<&- </dev/null >/dev/null 2>&1 || rc=$?`
    : `    runuser -u "$GAME_USER" -- /usr/bin/env SHELL=/bin/bash /bin/bash -c 'cd "$1" && TMUX_TMPDIR="$3" exec timeout -k 30s ${INSTALL_TIMEOUT_MINUTES}m ./"$2" auto-install' opscrew "$HOME_DIR" "$SERVER_SCRIPT" "$TMUX_DIR" 9<&- </dev/null >/dev/null 2>&1 || rc=$?`;

  const installOrSeedBlock =
    seedFrom === undefined
      ? `# Do not adopt another apply's partial download. Only retry the same game's
# interrupted installation. Keep installer output (which may contain secrets) off SSH.
(
  flock -n 9 || fail "Another LinuxGSM installation is running. Wait for it to finish and retry."
  [ ! -L "$SCRIPT_PATH" ] || fail "$SCRIPT_PATH must not be a symlink."
  probe_game_files || fail "Cannot safely inspect $HOME_DIR/serverfiles. Check its type and permissions."
  if [ -e "$PENDING_INSTALL" ]; then
    [ -f "$PENDING_INSTALL" ] && [ "$(cat "$PENDING_INSTALL")" = "$SERVER_SCRIPT" ] ||
      fail "Another game has an unfinished install in $HOME_DIR. Check its files before retrying."
  elif [ "$game_files" = present ] && [ ! -x "$SCRIPT_PATH" ]; then
    # Refuse before creating a launcher, or the next retry would adopt these files.
    fail "Existing game files in $HOME_DIR have no $SERVER_SCRIPT launcher. Move the files to a safe location or explicitly approve removal with purgeData before switching games."
  fi
  if [ ! -x "$SCRIPT_PATH" ]; then
    runuser -u "$GAME_USER" -- /usr/bin/env SHELL=/bin/bash /bin/bash -c 'cd "$1" && ./linuxgsm.sh "$2"' opscrew "$HOME_DIR" "$SERVER_SCRIPT" 9<&- </dev/null >/dev/null 2>&1 ||
      fail "LinuxGSM could not create $SERVER_SCRIPT. Check the launcher name and network access."
  fi
  [ -f "$SCRIPT_PATH" ] && [ -x "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] ||
    fail "LinuxGSM did not create an executable $SCRIPT_PATH. Check the launcher name."
${steamWrites ? `${steamWriteLines(" 9<&-")}\n` : ""}  if [ "$game_files" != present ] || [ -e "$PENDING_INSTALL" ]; then
    if systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null; then
      fail "Stop $UNIT_NAME before retrying the game install. Check $HOME_DIR/serverfiles first."
    fi
    printf '%s\\n' "$SERVER_SCRIPT" | write_file "$PENDING_INSTALL" 0600
    rc=0
${autoInstall}
    case "$rc" in
      0) ;;
${steam ? `${STEAM_INSTALL_ANSWERS}\n` : ""}      124|137) fail "LinuxGSM auto-install timed out. Check network access and free space, then retry." ;;
      *) fail "LinuxGSM auto-install failed (exit $rc). Check $HOME_DIR/log and retry." ;;
    esac
    probe_game_files && [ "$game_files" = present ] ||
      fail "LinuxGSM auto-install left no game files. Check $HOME_DIR/log and retry."
    rm -f "$PENDING_INSTALL"
  fi
) 9< "$ETC_DIR"`
      : `# Create the launcher first, then seed the verified migration backup as $GAME_USER before
# probing serverfiles (so auto-install does not run and existing-files refusal does not fire).
# Hold the migration lock strictly inside this subshell so systemd/service children never inherit fd 9.
(
  flock -n 8 || fail "Another LinuxGSM installation is running. Wait for it to finish and retry."
  acquire_move_lock
  [ ! -L "$SCRIPT_PATH" ] || fail "$SCRIPT_PATH must not be a symlink."
  [ ! -L "$SEEDED_MARKER" ] || fail "$SEEDED_MARKER must not be a symlink."
  probe_game_files || fail "Cannot safely inspect $HOME_DIR/serverfiles. Check its type and permissions."
  is_seed_retry=0
  already_seeded=0
  if [ -e "$PENDING_INSTALL" ]; then
    if [ -f "$PENDING_INSTALL" ] && [ "$(cat "$PENDING_INSTALL")" = "seed:$MIGRATION_ID" ]; then
      is_seed_retry=1
    else
      fail "Another game or migration has an unfinished install in $HOME_DIR. Check its files before retrying."
    fi
  elif [ -f "$SEEDED_MARKER" ] && [ "$(cat "$SEEDED_MARKER")" = "seed:$MIGRATION_ID" ] && [ "$game_files" = present ] && [ -x "$SCRIPT_PATH" ]; then
    already_seeded=1
  elif [ "$game_files" = present ] && [ ! -x "$SCRIPT_PATH" ]; then
    # Refuse before creating a launcher, or the next retry would adopt these files.
    fail "Existing game files in $HOME_DIR have no $SERVER_SCRIPT launcher. Move the files to a safe location or explicitly approve removal with purgeData before switching games."
  elif [ "$game_files" = present ]; then
    fail "Existing game files in $HOME_DIR prevent seeding from migration $MIGRATION_ID. Move them away or remove with purgeData before migrating."
  fi
  if [ ! -x "$SCRIPT_PATH" ]; then
    runuser -u "$GAME_USER" -- /usr/bin/env SHELL=/bin/bash /bin/bash -c 'cd "$1" && ./linuxgsm.sh "$2"' opscrew "$HOME_DIR" "$SERVER_SCRIPT" 8<&- 9<&- </dev/null >/dev/null 2>&1 ||
      fail "LinuxGSM could not create $SERVER_SCRIPT. Check the launcher name and network access."
  fi
  [ -f "$SCRIPT_PATH" ] && [ -x "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] ||
    fail "LinuxGSM did not create an executable $SCRIPT_PATH. Check the launcher name."
  if [ "$already_seeded" != "1" ]; then
    if systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null; then
      fail "Stop $UNIT_NAME before seeding $HOME_DIR."
    fi
    verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"
    check_archive_matches_manifest "$ARCHIVE_FILE" "$MANIFEST_FILE" ||
      fail "Migration manifest does not match the verified backup archive."
    [ ! -L "$HOME_DIR/lgsm" ] || fail "$HOME_DIR/lgsm must not be a symlink."
    [ ! -L "$HOME_DIR/lgsm/config-lgsm" ] || fail "$HOME_DIR/lgsm/config-lgsm must not be a symlink."
    if [ "$is_seed_retry" = "1" ]; then
      runuser -u "$GAME_USER" -- /bin/sh -c 'set -eu
home=$1; script=$2
[ -d "$home" ] && [ ! -L "$home" ] || exit 3
cd "$home"
for item in .[!.]* ..?* *; do
  [ -e "$item" ] || [ -L "$item" ] || continue
  case "$item" in
    .tmux|linuxgsm.sh|"$script") continue ;;
    lgsm)
      if [ -d lgsm ] && [ ! -L lgsm ]; then
        rm -rf --one-file-system -- lgsm/config-lgsm
        rmdir lgsm 2>/dev/null || true
      else
        rm -rf --one-file-system -- lgsm
      fi
      ;;
    *) rm -rf --one-file-system -- "$item" ;;
  esac
done' opscrew "$HOME_DIR" "$SERVER_SCRIPT" 8<&- 9<&- </dev/null >/dev/null 2>&1 ||
        fail "Could not clear the incomplete migration seed in $HOME_DIR as $GAME_USER."
    elif runuser -u "$GAME_USER" -- /bin/sh -c '[ -e "$1" ] && [ -n "$(ls -A "$1" 2>/dev/null)" ]' opscrew "$HOME_DIR/lgsm/config-lgsm" 8<&- 9<&- </dev/null >/dev/null 2>&1; then
      fail "Existing LinuxGSM configs in $HOME_DIR/lgsm/config-lgsm prevent seeding from migration $MIGRATION_ID. Move them away or remove with purgeData before migrating."
    fi
    # Re-check Docker container state under lock right before extraction (closes TOCTOU).
    check_docker_containers_for_seed
    printf 'seed:%s\\n' "$MIGRATION_ID" | write_file "$PENDING_INSTALL" 0600
    extract_migrated_archive "$HOME_DIR" "$GAME_USER" "$ARCHIVE_FILE" "$FROM_RUNTIME" "$TO_RUNTIME" 8<&- 9<&-
    rewrite_migrated_links "$HOME_DIR" "$GAME_USER" "$FROM_RUNTIME" "$TO_RUNTIME" "$OLD_HOME" "$NEW_HOME" 8<&- 9<&-
    verify_migrated_manifest "$HOME_DIR" "$GAME_USER" "$MANIFEST_FILE" "$FROM_RUNTIME" "$TO_RUNTIME" "$OLD_HOME" "$NEW_HOME" 0 8<&- 9<&-
    printf 'seed:%s\\n' "$MIGRATION_ID" | write_file "$SEEDED_MARKER" 0600
    rm -f "$PENDING_INSTALL"
  fi
  probe_game_files || fail "Cannot safely inspect $HOME_DIR/serverfiles. Check its type and permissions."
  [ "$game_files" = present ] && [ ! -e "$PENDING_INSTALL" ] ||
    fail "Migration seed in $HOME_DIR left no game files in serverfiles. Check the migration backup and retry."
) 8< "$ETC_DIR"`;

  // Beside a migration's seed, which brings its own copy of the file, and before an installed game
  // starts again: LinuxGSM's next download uses the new login.
  const steamSeed = steamWrites && seedFrom !== undefined ? `\n${steamWriteLines()}` : "";

  const seedCheckLine =
    seedFrom === undefined
      ? ""
      : `\n[ -f "$SEEDED_MARKER" ] && [ ! -L "$SEEDED_MARKER" ] && [ "$(cat "$SEEDED_MARKER")" = "seed:$MIGRATION_ID" ] || ok=0`;

  const seedVerifyLine =
    seedFrom === undefined
      ? ""
      : `\n[ -f "$SEEDED_MARKER" ] && [ ! -L "$SEEDED_MARKER" ] && [ "$(cat "$SEEDED_MARKER")" = "seed:$MIGRATION_ID" ] || fail "Migration seed marker $SEEDED_MARKER is missing or does not match $MIGRATION_ID." 5`;

  return {
    check: buildScript(
      "linuxgsm.install.check",
      checkAndVerifyParams,
      `${GAME_FILES_PROBE}
${LGSM_SHA_FUNCTION}
${ports.functions}${steamFunctions}${firstFunctions}ok=1
game_ready || ok=0${seedCheckLine}
# A successful 'stop' is intentional. Only repair missing, disabled or failed units.
systemctl is-enabled --quiet "$UNIT_NAME" 2>/dev/null || ok=0
if systemctl is-failed --quiet "$UNIT_NAME" 2>/dev/null; then ok=0; fi
# After a step cut off before its daemon-reload, or something else's drop-in. The step then reads the
# files again; it stops a running game only to change its ports.
if ${RELOAD_DUE}; then ok=0; fi
g_uid=$(id -u "$GAME_USER" 2>/dev/null || echo '')
g_gid=$(id -g "$GAME_USER" 2>/dev/null || echo '')
[ -n "$g_uid" ] && [ -n "$g_gid" ] || ok=0
if [ -d "$HOME_DIR" ] && [ ! -L "$HOME_DIR" ]; then
  h_perm=$(stat -c '%u:%g:%a' "$HOME_DIR" 2>/dev/null || echo '')
  [ "$h_perm" = "$g_uid:$g_gid:750" ] || ok=0
else
  ok=0
fi
if [ -d "$TMUX_DIR" ] && [ ! -L "$TMUX_DIR" ]; then
  t_perm=$(stat -c '%u:%g:%a' "$TMUX_DIR" 2>/dev/null || echo '')
  [ "$t_perm" = "$g_uid:$g_gid:700" ] || ok=0
else
  ok=0
fi
[ ! -e "$ENV_PATH" ] && [ ! -L "$ENV_PATH" ] || ok=0
[ -f "$SCRIPT_PATH" ] && [ -x "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] || ok=0
lgsm_sha=''
[ -z "$g_uid" ] || lgsm_sha=$(lgsm_sha)
if [ -n "$lgsm_sha" ]; then
  echo "prev.linuxgsm_sha256=$lgsm_sha"
  [ "$lgsm_sha" = "$LINUXGSM_SHA" ] || ok=0
else
  ok=0
fi
if [ -f "$UNIT_PATH" ] && [ ! -L "$UNIT_PATH" ]; then
  u_sha=$(sha256sum "$UNIT_PATH" | awk '{print $1}')
  echo "prev.unit_sha256=$u_sha"
  [ "$u_sha" = "$UNIT_SHA" ] || ok=0
else
  ok=0
fi
if [ -f "$JOURNAL_HELPER_PATH" ] && [ ! -L "$JOURNAL_HELPER_PATH" ]; then
  jh_perm=$(stat -c '%u:%g:%a' "$JOURNAL_HELPER_PATH" 2>/dev/null || echo '')
  jh_sha=$(sha256sum "$JOURNAL_HELPER_PATH" | awk '{print $1}')
  [ "$jh_perm" = "0:0:755" ] && [ "$jh_sha" = "$JOURNAL_HELPER_SHA" ] || ok=0
else
  ok=0
fi
if [ -f "$JOURNAL_SUDOERS_PATH" ] && [ ! -L "$JOURNAL_SUDOERS_PATH" ]; then
  js_perm=$(stat -c '%u:%g:%a' "$JOURNAL_SUDOERS_PATH" 2>/dev/null || echo '')
  js_sha=$(sha256sum "$JOURNAL_SUDOERS_PATH" | awk '{print $1}')
  [ "$js_perm" = "0:0:440" ] && [ "$js_sha" = "$JOURNAL_SUDOERS_SHA" ] || ok=0
else
  ok=0
fi
# Without the agent's own step, no agent file may remain.
if [ "$SEPARATE_AGENT" != "1" ]; then
  for file in "$SUDOERS_PATH" "$UPDATE_HELPER_PATH" "$SEND_HELPER_PATH"; do
    [ ! -e "$file" ] && [ ! -L "$file" ] || ok=0
  done
fi
${ports.check}${start.check}${bedrock.check}${
  steamWrites
    ? "# The login differs from the server's: the inspection compared them, and nothing here says how.\nok=0\n"
    : steam
      ? "steam_block_last && steam_mode_ok || ok=0\n"
      : ""
}${first ? FIRST_PASSWORD_CHECK : ""}if [ "$ok" = "1" ]; then
  echo state=in-place
  exit 0
fi
echo state=change`,
    ),
    apply: buildScript(
      "linuxgsm.install.apply",
      applyScriptParams,
      `${APT_FUNCTIONS}
${GAME_FILES_PROBE}
${LGSM_SHA_FUNCTION}${seedHelpersHeader}
${ports.functions}${steamFunctions}${firstFunctions}${steamWrites ? `${STEAM_READ_VALUES}\n` : ""}${ports.applyStart}${start.read}[ ! -L "$ROOT_DIR" ] || fail "$ROOT_DIR must not be a symlink."
[ ! -L "$HOME_DIR" ] || fail "$HOME_DIR must not be a symlink."
[ ! -L "$ETC_DIR" ] || fail "$ETC_DIR must not be a symlink."
[ ! -L "$PENDING_INSTALL" ] || fail "$PENDING_INSTALL must not be a symlink."
command -v systemctl >/dev/null 2>&1 || fail "LinuxGSM requires systemd. Install systemd before retrying."
${dockerContainerCheck}
# pigz and some i386 libraries are in Ubuntu's universe component, which minimal images leave off.
# Its sources stay the user's: say what to enable before anything changes.
os_id=$(sed -n 's/^ID=//p' /etc/os-release 2>/dev/null | tr -d "\\"'" | head -n 1) || os_id=''
if [ "$os_id" = ubuntu ]; then
  universe=0
  # One-line sources: a "deb" line naming universe.
  for file in /etc/apt/sources.list /etc/apt/sources.list.d/*.list; do
    [ -f "$file" ] || continue
    if awk '{ sub(/#.*/, "") } $1 == "deb" { for (i = 2; i <= NF; i++) if ($i == "universe") found = 1 } END { exit found ? 0 : 1 }' "$file"; then
      universe=1
    fi
  done
  # deb822 sources, stanza by stanza: field names in any case, values continued on indented
  # lines; a stanza counts only with "deb" in Types, universe in Components and not turned off
  # (Enabled: no, or another of apt's words for no).
  for file in /etc/apt/sources.list.d/*.sources; do
    [ -f "$file" ] || continue
    if awk '
      function stanza_end() {
        if (types ~ / deb / && comps ~ / universe / && enabled !~ / (no|false|without|off|disable) /) found = 1
        types = ""; comps = ""; enabled = ""; field = ""
      }
      function add(v) {
        v = " " tolower(v) " "; gsub(/[ \\t]+/, " ", v)
        if (field == "types") types = types v
        else if (field == "components") comps = comps v
        else if (field == "enabled") enabled = enabled v
      }
      /^#/ { next }
      /^[ \\t]*$/ { stanza_end(); next }
      /^[ \\t]/ { add($0); next }
      { i = index($0, ":"); if (i == 0) { field = ""; next }
        field = tolower(substr($0, 1, i - 1)); add(substr($0, i + 1)) }
      END { stanza_end(); exit found ? 0 : 1 }' "$file"; then
      universe=1
    fi
  done
  [ "$universe" = 1 ] ||
    fail "Enable Ubuntu's universe component (\\\`sudo add-apt-repository universe\\\`) and run \\\`opscrew provision\\\` again."
fi
if [ "$NEEDS_I386" = "1" ]; then
  [ "$(dpkg --print-architecture)" = amd64 ] ||
    fail "$SERVER_SCRIPT requires i386 libraries for SteamCMD or the game itself. Use an x86-64 (amd64) server."
  dpkg --add-architecture i386
fi
apt_get update
# shellcheck disable=SC2086
apt_get install --no-install-recommends $APT_PACKAGES
if ! id -u "$GAME_USER" >/dev/null 2>&1; then
  nologin_shell=/usr/sbin/nologin
  [ -x "$nologin_shell" ] || nologin_shell=/sbin/nologin
  useradd --system --home-dir "$HOME_DIR" --no-create-home --shell "$nologin_shell" "$GAME_USER"
fi
install -d -m 0755 -o root -g root "$ROOT_DIR"
install -d -m 0755 -o root -g root "$ETC_DIR"
install -d -m 0750 -o "$GAME_USER" -g "$GAME_USER" "$HOME_DIR"
# Create .tmux as the unprivileged game user so root never follows symlinks inside $HOME_DIR.
[ ! -L "$TMUX_DIR" ] || fail "$TMUX_DIR must not be a symlink."
runuser -u "$GAME_USER" -- /bin/sh -c 'mkdir -p "$1" && chmod 0700 "$1"' opscrew "$TMUX_DIR" </dev/null
# Nothing reads the empty environment file older versions created.
rm -f "$ENV_PATH"

lgsm_dest="$HOME_DIR/linuxgsm.sh"
[ ! -L "$lgsm_dest" ] || fail "$lgsm_dest must not be a symlink."
need_lgsm=1
if [ -f "$lgsm_dest" ] && [ -x "$lgsm_dest" ] && [ "$(lgsm_sha)" = "$LINUXGSM_SHA" ]; then
  need_lgsm=0
fi
if [ "$need_lgsm" = "1" ]; then
  # Download and verify inside a root-only temp dir, then write as $GAME_USER (no root write in $HOME_DIR).
  tmp_dir=$(mktemp -d /tmp/opscrew-lgsm.XXXXXX)
  trap 'rm -rf "$tmp_dir"' EXIT
  chmod 0700 "$tmp_dir"
  curl -fsSL --proto '=https' --tlsv1.2 "$LINUXGSM_URL" -o "$tmp_dir/linuxgsm.sh"
  actual_sha=$(sha256sum "$tmp_dir/linuxgsm.sh" | awk '{print $1}')
  if [ "$actual_sha" != "$LINUXGSM_SHA" ]; then
    fail "Downloaded linuxgsm.sh SHA-256 ($actual_sha) did not match pinned hash ($LINUXGSM_SHA)."
  fi
  runuser -u "$GAME_USER" -- /bin/sh -c 'umask 027 && tmp="$1.tmp.$$" && rm -f "$tmp" && cat > "$tmp" && chmod 0750 "$tmp" && mv -f "$tmp" "$1"' opscrew "$lgsm_dest" < "$tmp_dir/linuxgsm.sh"
  rm -rf "$tmp_dir"
  trap - EXIT
fi

${installOrSeedBlock}${steamSeed}

${ports.applyPorts}${
  first ? firstPasswordApply(stopGameLines("change its first password")) : ""
}${data.startScript === undefined ? "" : start.apply}${bedrock.apply}tmp_unit="$UNIT_PATH.tmp.$$"
rm -f "$tmp_unit"
printf '%s' "$UNIT_B64" | base64 -d > "$tmp_unit"
chown root:root "$tmp_unit"
chmod 0644 "$tmp_unit"
mv -f "$tmp_unit" "$UNIT_PATH"

install -d -m 0755 -o root -g root "$LIBEXEC_DIR"
tmp_jhelper="$JOURNAL_HELPER_PATH.tmp.$$"
rm -f "$tmp_jhelper"
printf '%s' "$JOURNAL_HELPER_B64" | base64 -d > "$tmp_jhelper"
chown root:root "$tmp_jhelper"
chmod 0755 "$tmp_jhelper"
mv -f "$tmp_jhelper" "$JOURNAL_HELPER_PATH"

install -d -m 0750 -o root -g root "$SUDOERS_DIR"
tmp_jsudo="$JOURNAL_SUDOERS_PATH.tmp.$$"
rm -f "$tmp_jsudo"
printf '%s' "$JOURNAL_SUDOERS_B64" | base64 -d > "$tmp_jsudo"
chown root:root "$tmp_jsudo"
chmod 0440 "$tmp_jsudo"
command -v visudo >/dev/null 2>&1 || { rm -f "$tmp_jsudo"; fail "visudo is required to validate $JOURNAL_SUDOERS_PATH before installing."; }
visudo -cf "$tmp_jsudo" >/dev/null || { rm -f "$tmp_jsudo"; fail "Generated journal sudoers file failed visudo validation."; }
mv -f "$tmp_jsudo" "$JOURNAL_SUDOERS_PATH"

# Without the agent's own step, remove the agent files an older version installed.
if [ "$SEPARATE_AGENT" != "1" ]; then
  rm -f "$SUDOERS_PATH" "$UPDATE_HELPER_PATH" "$SEND_HELPER_PATH"
fi

# A restore's drop-in keeps the game stopped only while a restore holds the app: a stale one goes.
${restoreHolds(data.app)} || ${removeRestoreGuard(linuxGsmUnitPath(data.app))}

${ports.applyUfw}systemctl daemon-reload
${data.startScript === undefined ? start.apply : ""}systemctl enable --now "$UNIT_NAME" || fail "${start.startFailure}"`,
    ),
    verify: buildScript(
      "linuxgsm.install.verify",
      checkAndVerifyParams,
      `${FAIL_FUNCTION}
${GAME_FILES_PROBE}
${LGSM_SHA_FUNCTION}
${ports.functions}${steamFunctions}${firstFunctions}id -u "$GAME_USER" >/dev/null 2>&1 || fail "Game user $GAME_USER was not created." 5
g_uid=$(id -u "$GAME_USER")
g_gid=$(id -g "$GAME_USER")
[ -d "$HOME_DIR" ] && [ ! -L "$HOME_DIR" ] || fail "Game home $HOME_DIR is missing." 5
[ "$(stat -c '%u:%g:%a' "$HOME_DIR" 2>/dev/null || echo '')" = "$g_uid:$g_gid:750" ] || fail "Game home $HOME_DIR permissions drifted." 5
[ -d "$TMUX_DIR" ] && [ ! -L "$TMUX_DIR" ] || fail "Game tmux dir $TMUX_DIR is missing." 5
[ "$(stat -c '%u:%g:%a' "$TMUX_DIR" 2>/dev/null || echo '')" = "$g_uid:$g_gid:700" ] || fail "Game tmux dir $TMUX_DIR permissions drifted." 5
[ ! -e "$ENV_PATH" ] && [ ! -L "$ENV_PATH" ] || fail "The old environment file $ENV_PATH still exists." 5
[ -f "$HOME_DIR/linuxgsm.sh" ] && [ ! -L "$HOME_DIR/linuxgsm.sh" ] || fail "linuxgsm.sh is missing." 5
actual_lgsm=$(lgsm_sha)
[ "$actual_lgsm" = "$LINUXGSM_SHA" ] || fail "linuxgsm.sh SHA-256 mismatch (\${actual_lgsm:-unreadable} != $LINUXGSM_SHA)." 5
[ -f "$SCRIPT_PATH" ] && [ -x "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] || fail "LinuxGSM server script $SCRIPT_PATH is missing." 5
game_ready || fail "LinuxGSM game files are missing or incomplete. Check $HOME_DIR/log and retry." 5${seedVerifyLine}
if ! systemctl is-active --quiet "$UNIT_NAME"; then
  ! ${restoreHolds(data.app)} ||
    fail "$UNIT_NAME is not running: a restore holds the app, so the game stays stopped until its data is back. Wait until that restore ends, or finish it with opscrew restore <id> --allow-other-version (${holdPath(data.app)} on the server names each snapshot that has to go back), then run the command again." 5
  fail "$UNIT_NAME is not running. Check its journal and retry." 5
fi
[ -f "$UNIT_PATH" ] && [ ! -L "$UNIT_PATH" ] || fail "Systemd unit $UNIT_PATH is missing." 5
actual_unit=$(sha256sum "$UNIT_PATH" | awk '{print $1}')
[ "$actual_unit" = "$UNIT_SHA" ] || fail "Systemd unit SHA-256 mismatch ($actual_unit != $UNIT_SHA)." 5
[ -f "$JOURNAL_HELPER_PATH" ] && [ ! -L "$JOURNAL_HELPER_PATH" ] || fail "Journal helper $JOURNAL_HELPER_PATH is missing." 5
actual_jhelper=$(sha256sum "$JOURNAL_HELPER_PATH" | awk '{print $1}')
[ "$actual_jhelper" = "$JOURNAL_HELPER_SHA" ] || fail "Journal helper SHA-256 mismatch ($actual_jhelper != $JOURNAL_HELPER_SHA)." 5
[ -f "$JOURNAL_SUDOERS_PATH" ] && [ ! -L "$JOURNAL_SUDOERS_PATH" ] || fail "Journal sudoers file $JOURNAL_SUDOERS_PATH is missing." 5
actual_jsudo=$(sha256sum "$JOURNAL_SUDOERS_PATH" | awk '{print $1}')
[ "$actual_jsudo" = "$JOURNAL_SUDOERS_SHA" ] || fail "Journal sudoers SHA-256 mismatch ($actual_jsudo != $JOURNAL_SUDOERS_SHA)." 5
if [ "$SEPARATE_AGENT" != "1" ]; then
  for file in "$SUDOERS_PATH" "$UPDATE_HELPER_PATH" "$SEND_HELPER_PATH"; do
    [ ! -e "$file" ] && [ ! -L "$file" ] || fail "The old agent file $file still exists." 5
  done
fi${ports.verify}${start.verify}${bedrock.verify}${
        steam
          ? "\nsteam_block_last && steam_mode_ok || fail \"The game's Steam login isn't in $STEAM_SECRETS, or others can read it. Run the command again.\" 5"
          : ""
      }${first ? FIRST_PASSWORD_VERIFY : ""}`,
    ),
    ...(steamWrites
      ? { secrets: { names: ["steamUser", "steamPassword"] as const, required: true } }
      : {}),
    // The ports helper and the start script are too large for the script: they follow on standard
    // input, as base64.
    ...(data.portsHelper === undefined && start.payload === ""
      ? {}
      : {
          payload: `${
            data.portsHelper === undefined
              ? ""
              : `${Buffer.from(data.portsHelper, "utf8").toString("base64")}\n`
          }${start.payload}`,
        }),
    doing: `installing bare-metal LinuxGSM runtime (${data.serverScript}) for ${data.app}`,
    // Allow time for apt, bootstrapping and service startup beyond the remote download limit.
    timeoutMs:
      (INSTALL_TIMEOUT_MINUTES + 30 + (data.startScript === undefined ? 0 : START_SCRIPT_MINUTES)) *
      60_000,
  };
}
