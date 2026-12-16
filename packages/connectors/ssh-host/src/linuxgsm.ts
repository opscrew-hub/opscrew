// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Hash-approved root-owned host step for the bare-metal LinuxGSM game-server runtime
 * (ADR 0043 bare-metal LinuxGSM amendment, feature 082, issue #346).
 *
 * Installs a dedicated unprivileged user (`gamesrv-<app>`, nologin shell), home
 * `/srv/gamesrv/<app>` (`0750`), private tmux socket dir `/srv/gamesrv/<app>/.tmux` (`0700`,
 * created as the game user so root never follows symlinks inside the game home), root-owned
 * environment file `/etc/opscrew/gamesrv/<app>.env` (`root:gamesrv-<app>`, `0640`),
 * SHA-256-verified `linuxgsm.sh` (downloaded in a root-only temp dir and written as the game
 * user), a hardened `opscrew-gamesrv-<app>.service` unit, and — when the game-server action agent
 * is enabled — fixed-argument sudoers rules (zero wildcards, `visudo -cf` required) and a
 * root-owned stdin-only tmux send helper targeting LinuxGSM's named socket.
 *
 * Always runs as `root` (never in `LOGIN_STEPS`) so neither the game user nor the deploy user can
 * alter the systemd unit, sudoers rules, env file, or pinned `linuxgsm.sh` without a fresh SHA-256
 * hash-approved host plan.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import {
  type DesiredNativeAgent,
  nativeAgentInstallStep,
  nativeAgentPaths,
  nativeAgentProbe,
  nativeAgentRemovalStep,
} from "./native-game-agent";
import { type HostPrivilege, readAsRoot } from "./privilege";
import { APT_FUNCTIONS, buildScript, FAIL_FUNCTION } from "./shell";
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

/** Root-owned directory holding per-app RCON `.env` files outside game-user-writable homes. */
export const LINUXGSM_ETC_DIR = "/etc/opscrew/gamesrv";

/** Systemd unit directory for OpsCrew bare-metal LinuxGSM units. */
export const LINUXGSM_SYSTEMD_DIR = "/etc/systemd/system";

export const LINUXGSM_UNIT_HEADER =
  "# Managed by OpsCrew (feature 082, ADR 0043). Do not edit by hand.";

/** Sudoers drop-in directory for fixed-argument game-agent rules. */
export const LINUXGSM_SUDOERS_DIR = "/etc/sudoers.d";

/** Root-owned directory holding the stdin-only tmux console send helper. */
export const LINUXGSM_LIBEXEC_DIR = "/usr/local/libexec";

/** Strict LinuxGSM server script name (e.g. `valheimserver`, `cs2server`, `mcserver`). */
export const LINUXGSM_SERVER_SCRIPT_RE = /^[a-z][a-z0-9]{1,31}$/;

/** Strict Linux username for `agentUser` in sudoers rules. */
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

// v26.6.0 launchers whose lgsm/config-default/config-lgsm/*/_default.cfg has no
// appid. Keep these off i386 unless the game itself requests a multiarch dependency.
const NON_STEAM_SERVERS = new Set([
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
  const steamDependencies = NON_STEAM_SERVERS.has(serverScript)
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

const LinuxGsmConsoleSchema = z.enum(["linuxgsm", "rcon"]);
export type LinuxGsmConsole = z.infer<typeof LinuxGsmConsoleSchema>;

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

/** Root-owned environment file for RCON secrets: `/etc/opscrew/gamesrv/<app>.env` (`0640`, `root:<user>`). */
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

/** Sudoers drop-in path: `/etc/sudoers.d/opscrew-game-agent-<app>`. */
export function linuxGsmSudoersPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_SUDOERS_DIR}/opscrew-game-agent-${app}`;
}

/** Root-owned stdin-only tmux console send helper: `/usr/local/libexec/opscrew-linuxgsm-send-<app>`. */
export function linuxGsmSendHelperPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-send-${app}`;
}

/** Root-owned update wrapper keeping systemd sandboxing intact: `/usr/local/libexec/opscrew-linuxgsm-update-<app>`. */
export function linuxGsmUpdateHelperPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-update-${app}`;
}

/** Root-owned read-only journal helper for `opscrew logs`: `/usr/local/libexec/opscrew-linuxgsm-journal-<app>`. */
export function linuxGsmJournalHelperPath(app: string): string {
  AppNameSchema.parse(app);
  return `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-journal-${app}`;
}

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
}

/** Renders the hardened systemd unit file for a bare-metal LinuxGSM game server. */
export function renderLinuxGsmUnit(input: LinuxGsmUnitInput): string {
  AppNameSchema.parse(input.app);
  LinuxGsmServerScriptSchema.parse(input.serverScript);
  const user = linuxGsmUser(input.app);
  const home = linuxGsmHomeDir(input.app);
  const tmuxDir = linuxGsmTmuxDir(input.app);
  const envFile = linuxGsmEnvPath(input.app);
  const lines = [
    LINUXGSM_UNIT_HEADER,
    "[Unit]",
    `Description=OpsCrew LinuxGSM game server (${input.app}: ${input.serverScript})`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=oneshot",
    "RemainAfterExit=yes",
    `User=${user}`,
    `Group=${user}`,
    `WorkingDirectory=${home}`,
    `Environment=TMUX_TMPDIR=${tmuxDir}`,
    `EnvironmentFile=-${envFile}`,
    // tmux uses SHELL to launch the game. Set it after EnvironmentFile is loaded
    // so neither that file nor the account's nologin shell can override it.
    `ExecStart=/usr/bin/env SHELL=/bin/bash ${home}/${input.serverScript} start`,
    `ExecStop=/usr/bin/env SHELL=/bin/bash ${home}/${input.serverScript} stop`,
    "NoNewPrivileges=true",
    "ProtectSystem=strict",
    "ProtectHome=true",
    "PrivateTmp=true",
    `ReadWritePaths=${home}`,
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
      ? [`/usr/bin/tmux -S "$sock" capture-pane -p -S -200 -t "${paneTarget}"`]
      : [
          `/usr/bin/tmux -S "$sock" send-keys -t "${paneTarget}" -l -- "$line"`,
          `/usr/bin/tmux -S "$sock" send-keys -t "${paneTarget}" Enter`,
        ]),
    "",
  ].join("\n");
}

/**
 * Renders the root-owned update wrapper (`0755`, `root:root`) that stops the hardened systemd
 * unit, runs LinuxGSM `update` as the unprivileged game user, and starts the unit again so
 * `PrivateTmp`, `TMUX_TMPDIR`, `EnvironmentFile`, and cgroup limits remain intact.
 */
export function renderLinuxGsmUpdateHelper(app: string, serverScript: string): string {
  AppNameSchema.parse(app);
  LinuxGsmServerScriptSchema.parse(serverScript);
  const gameUser = linuxGsmUser(app);
  const home = linuxGsmHomeDir(app);
  const tmuxDir = linuxGsmTmuxDir(app);
  const unit = linuxGsmUnitName(app);
  return [
    "#!/bin/sh",
    "# Managed by OpsCrew (feature 082, ADR 0043). Do not edit by hand.",
    "set -eu",
    `/usr/bin/systemctl stop ${unit} || true`,
    "rc=0",
    `/usr/sbin/runuser -u ${gameUser} -- /bin/bash -c 'cd "$1" && TMUX_TMPDIR="$2" ./"$3" update' opscrew ${home} ${tmuxDir} ${serverScript} || rc=$?`,
    `/usr/bin/systemctl start ${unit}`,
    'exit "$rc"',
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

export interface LinuxGsmSudoersInput {
  app: string;
  serverScript: string;
  agentUser: string;
  console: LinuxGsmConsole;
}

/**
 * Renders fixed-argument sudoers rules (zero wildcards, `""` for no-argument commands) for the
 * game-server action agent to control only this app's systemd unit, run LinuxGSM `update`, and
 * (for `console: "linuxgsm"`) invoke the root-owned stdin-only tmux send helper as `gamesrv-<app>`.
 */
export function renderLinuxGsmSudoers(input: LinuxGsmSudoersInput): string {
  AppNameSchema.parse(input.app);
  LinuxGsmServerScriptSchema.parse(input.serverScript);
  if (!LINUX_USER_RE.test(input.agentUser)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid agentUser "${input.agentUser}".`);
  }
  const gameUser = linuxGsmUser(input.app);
  const unit = linuxGsmUnitName(input.app);
  const lines = [
    "# Managed by OpsCrew (feature 082, ADR 0043). Do not edit by hand.",
    `${input.agentUser} ALL=(root) NOPASSWD: /usr/bin/systemctl start ${unit}, /usr/bin/systemctl stop ${unit}, /usr/bin/systemctl restart ${unit}, /usr/bin/systemctl is-active ${unit}`,
    `${input.agentUser} ALL=(root) NOPASSWD: ${linuxGsmUpdateHelperPath(input.app)} ""`,
  ];
  if (input.console === "linuxgsm") {
    lines.push(
      `${input.agentUser} ALL=(${gameUser}) NOPASSWD: ${linuxGsmSendHelperPath(input.app)} ""`,
    );
  }
  lines.push("");
  return lines.join("\n");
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
    linuxgsmUrl: LinuxGsmUrlSchema,
    linuxgsmSha256: Sha256Schema,
    unitSha256: Sha256Schema,
    journalHelperSha256: Sha256Schema,
    journalSudoersSha256: Sha256Schema,
    separateAgent: z.literal(true).optional(),
    agentUser: z.string().regex(LINUX_USER_RE).optional(),
    console: LinuxGsmConsoleSchema.optional(),
    sudoersSha256: Sha256Schema.optional(),
    updateHelperSha256: Sha256Schema.optional(),
    sendHelperSha256: Sha256Schema.optional(),
  })
  .superRefine((p, ctx) => {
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
    if (p.separateAgent && p.agentUser !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Agent permissions must use a single approved step",
      });
    }
    if (p.agentUser !== undefined) {
      if (p.console === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["console"],
          message: "console is required when agentUser is set",
        });
        return;
      }
      const expectedSudoers = sha256Hex(
        renderLinuxGsmSudoers({
          app: p.app,
          serverScript: p.serverScript,
          agentUser: p.agentUser,
          console: p.console,
        }),
      );
      if (p.sudoersSha256 !== expectedSudoers) {
        ctx.addIssue({
          code: "custom",
          path: ["sudoersSha256"],
          message: "sudoersSha256 does not match rendered sudoers file",
        });
      }
      const expectedUpdateHelper = sha256Hex(renderLinuxGsmUpdateHelper(p.app, p.serverScript));
      if (p.updateHelperSha256 !== expectedUpdateHelper) {
        ctx.addIssue({
          code: "custom",
          path: ["updateHelperSha256"],
          message: "updateHelperSha256 does not match rendered update helper",
        });
      }
      if (p.console === "linuxgsm") {
        const expectedHelper = sha256Hex(renderLinuxGsmSendHelper(p.app, p.serverScript));
        if (p.sendHelperSha256 !== expectedHelper) {
          ctx.addIssue({
            code: "custom",
            path: ["sendHelperSha256"],
            message: "sendHelperSha256 does not match rendered tmux send helper",
          });
        }
      } else if (p.sendHelperSha256 !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["sendHelperSha256"],
          message: "sendHelperSha256 is only allowed when console is linuxgsm",
        });
      }
    } else if (
      p.console !== undefined ||
      p.sudoersSha256 !== undefined ||
      p.updateHelperSha256 !== undefined ||
      p.sendHelperSha256 !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["agentUser"],
        message:
          "agentUser is required when console, sudoersSha256, updateHelperSha256, or sendHelperSha256 is set",
      });
    }
  });

/** Validated `linuxgsm` removal step parameters. */
const LinuxGsmRemoveParamsSchema = z.strictObject({
  app: AppNameSchema,
  remove: z.literal(true),
  purgeData: z.boolean().optional(),
});

/** Observed read-only state of a bare-metal LinuxGSM installation on the host. */
export const LinuxGsmFactsSchema = z.strictObject({
  userPresent: z.boolean(),
  homePresent: z.boolean(),
  tmuxDirPresent: z.boolean(),
  envPresent: z.boolean().optional(),
  linuxgsmSha256: Sha256Schema.optional(),
  serverScriptPresent: z.boolean(),
  gameFilesPresent: z.boolean().optional(),
  unitSha256: Sha256Schema.optional(),
  journalHelperSha256: Sha256Schema.optional(),
  journalSudoersSha256: Sha256Schema.optional(),
  unitActive: z.boolean(),
  unitEnabled: z.boolean().optional(),
  unitFailed: z.boolean().optional(),
  nativeAgentPresent: z.boolean().optional(),
  nativeAgentSha256: Sha256Schema.optional(),
  sudoersSha256: Sha256Schema.optional(),
  updateHelperSha256: Sha256Schema.optional(),
  sendHelperSha256: Sha256Schema.optional(),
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
  return LinuxGsmFactsSchema.parse({
    userPresent: map.get("user") === "present",
    homePresent: map.get("home") === "present",
    tmuxDirPresent: map.get("tmux_dir") === "present",
    ...(map.has("env_file") ? { envPresent: map.get("env_file") === "present" } : {}),
    ...(sha("linuxgsm_sha256") === undefined ? {} : { linuxgsmSha256: sha("linuxgsm_sha256") }),
    serverScriptPresent: map.get("server_script") === "present",
    gameFilesPresent: map.get("game_files") === "present",
    ...(sha("unit_sha256") === undefined ? {} : { unitSha256: sha("unit_sha256") }),
    ...(sha("journal_helper_sha256") === undefined
      ? {}
      : { journalHelperSha256: sha("journal_helper_sha256") }),
    ...(sha("journal_sudoers_sha256") === undefined
      ? {}
      : { journalSudoersSha256: sha("journal_sudoers_sha256") }),
    unitActive: map.get("unit_active") === "active",
    unitEnabled: map.get("unit_enabled") === "yes",
    unitFailed: map.get("unit_failed") === "yes",
    ...(map.get("native_agent") === "present" ? { nativeAgentPresent: true } : {}),
    ...(sha("native_agent_sha256") === undefined
      ? {}
      : { nativeAgentSha256: sha("native_agent_sha256") }),
    ...(sha("sudoers_sha256") === undefined ? {} : { sudoersSha256: sha("sudoers_sha256") }),
    ...(sha("update_helper_sha256") === undefined
      ? {}
      : { updateHelperSha256: sha("update_helper_sha256") }),
    ...(sha("send_helper_sha256") === undefined
      ? {}
      : { sendHelperSha256: sha("send_helper_sha256") }),
  });
}

/** Read-only host inspection for a bare-metal LinuxGSM app. */
export async function inspectLinuxGsm(
  remote: RemoteExec,
  app: string,
  serverScript?: string,
  privilege: HostPrivilege = "root",
  rootImage?: string,
): Promise<LinuxGsmFacts> {
  AppNameSchema.parse(app);
  if (serverScript !== undefined) LinuxGsmServerScriptSchema.parse(serverScript);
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
    },
    `${GAME_FILES_PROBE}
game_ready && echo "game_files=present" || echo "game_files=absent"
id -u "$GAME_USER" >/dev/null 2>&1 && echo "user=present" || echo "user=absent"
[ -d "$HOME_DIR" ] && [ ! -L "$HOME_DIR" ] && echo "home=present" || echo "home=absent"
[ -d "$TMUX_DIR" ] && [ ! -L "$TMUX_DIR" ] && echo "tmux_dir=present" || echo "tmux_dir=absent"
[ -f "$ENV_PATH" ] && [ ! -L "$ENV_PATH" ] && echo "env_file=present" || echo "env_file=absent"
if [ -f "$HOME_DIR/linuxgsm.sh" ] && [ ! -L "$HOME_DIR/linuxgsm.sh" ]; then
  echo "linuxgsm_sha256=$(sha256sum "$HOME_DIR/linuxgsm.sh" | awk '{print $1}')"
fi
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
fi
if [ -f "$JOURNAL_SUDOERS_PATH" ] && [ ! -L "$JOURNAL_SUDOERS_PATH" ]; then
  echo "journal_sudoers_sha256=$(sha256sum "$JOURNAL_SUDOERS_PATH" | awk '{print $1}')"
fi
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null; then
  echo "unit_active=active"
else
  echo "unit_active=inactive"
fi
systemctl is-enabled --quiet "$UNIT_NAME" 2>/dev/null && echo "unit_enabled=yes" || echo "unit_enabled=no"
systemctl is-failed --quiet "$UNIT_NAME" 2>/dev/null && echo "unit_failed=yes" || echo "unit_failed=no"
if [ -f "$SUDOERS_PATH" ] && [ ! -L "$SUDOERS_PATH" ]; then
  echo "sudoers_sha256=$(sha256sum "$SUDOERS_PATH" | awk '{print $1}')"
fi
if [ -f "$UPDATE_HELPER_PATH" ] && [ ! -L "$UPDATE_HELPER_PATH" ]; then
  echo "update_helper_sha256=$(sha256sum "$UPDATE_HELPER_PATH" | awk '{print $1}')"
fi
if [ -f "$SEND_HELPER_PATH" ] && [ ! -L "$SEND_HELPER_PATH" ]; then
  echo "send_helper_sha256=$(sha256sum "$SEND_HELPER_PATH" | awk '{print $1}')"
fi
${nativeAgentProbe}`,
  );
  const res = await readAsRoot(
    remote,
    privilege,
    rootImage,
    script,
    "OpsCrew could not inspect the bare-metal LinuxGSM setup on the server.",
  );
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not inspect the bare-metal LinuxGSM setup for "${app}".`,
    );
  }
  return parseLinuxGsmFacts(res.stdout);
}

export type PlanLinuxGsmOptions =
  | {
      app: string;
      enabled: true;
      serverScript: string;
      aptPackages?: readonly string[] | undefined;
      memoryMb?: number | undefined;
      cpuQuotaPercent?: number | undefined;
      linuxgsmUrl: string;
      linuxgsmSha256: string;
      nativeAgent?: DesiredNativeAgent | undefined;
      agentUser?: string | undefined;
      console?: LinuxGsmConsole | undefined;
      current?: LinuxGsmFacts | undefined;
    }
  | {
      app: string;
      enabled: false;
      purgeData?: boolean | undefined;
      keepAgentBounds?: boolean | undefined;
      current?: LinuxGsmFacts | undefined;
    };

/**
 * Builds a deterministic, hash-bindable {@link HostPlan} to install, update, or remove a
 * bare-metal LinuxGSM game server on a Linux host.
 */
export function planLinuxGsm(options: PlanLinuxGsmOptions): HostPlan {
  AppNameSchema.parse(options.app);
  const current = options.current;
  const removeAgent =
    current?.nativeAgentPresent === true ||
    (current?.sudoersSha256 !== undefined && (!options.enabled || !options.agentUser));
  if (!options.enabled) {
    const cur = options.current;
    const alreadyGone =
      cur !== undefined &&
      !cur.unitActive &&
      cur.unitSha256 === undefined &&
      cur.journalHelperSha256 === undefined &&
      cur.journalSudoersSha256 === undefined &&
      cur.sudoersSha256 === undefined &&
      cur.updateHelperSha256 === undefined &&
      cur.sendHelperSha256 === undefined &&
      cur.envPresent !== true &&
      (!options.purgeData || (!cur.homePresent && !cur.userPresent));
    const params: Record<string, string | number | boolean> = {
      app: options.app,
      remove: true,
      ...(options.purgeData === true ? { purgeData: true } : {}),
    };
    const step: HostStep = {
      id: "linuxgsm",
      title: options.purgeData
        ? `Remove bare-metal LinuxGSM game server and data for "${options.app}"`
        : `Remove bare-metal LinuxGSM systemd unit and agent rules for "${options.app}"`,
      state: alreadyGone ? "in-place" : "change",
      scope: "app",
      params,
    };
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
  });
  const unitSha256 = sha256Hex(unitText);
  const journalHelperSha256 = sha256Hex(renderLinuxGsmJournalHelper(options.app));
  const journalSudoersSha256 = sha256Hex(renderLinuxGsmJournalSudoers(options.app));

  let sudoersSha256: string | undefined;
  let updateHelperSha256: string | undefined;
  let sendHelperSha256: string | undefined;
  if (options.agentUser !== undefined) {
    if (options.console === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "console is required when agentUser is configured for bare-metal LinuxGSM.",
      );
    }
    sudoersSha256 = sha256Hex(
      renderLinuxGsmSudoers({
        app: options.app,
        serverScript: options.serverScript,
        agentUser: options.agentUser,
        console: options.console,
      }),
    );
    updateHelperSha256 = sha256Hex(renderLinuxGsmUpdateHelper(options.app, options.serverScript));
    if (options.console === "linuxgsm") {
      sendHelperSha256 = sha256Hex(renderLinuxGsmSendHelper(options.app, options.serverScript));
    }
  }

  const rawParams = {
    app: options.app,
    ...(options.nativeAgent || removeAgent ? { separateAgent: true } : {}),
    serverScript: options.serverScript,
    installMode: INSTALL_MODE,
    baseAptPackages: baseAptPackages(options.serverScript),
    aptPackages: extraPkgs.join(" "),
    ...(options.memoryMb === undefined ? {} : { memoryMb: options.memoryMb }),
    ...(options.cpuQuotaPercent === undefined ? {} : { cpuQuotaPercent: options.cpuQuotaPercent }),
    linuxgsmUrl: options.linuxgsmUrl,
    linuxgsmSha256: options.linuxgsmSha256,
    unitSha256,
    journalHelperSha256,
    journalSudoersSha256,
    ...(options.agentUser === undefined ? {} : { agentUser: options.agentUser }),
    ...(options.console === undefined ? {} : { console: options.console }),
    ...(sudoersSha256 === undefined ? {} : { sudoersSha256 }),
    ...(updateHelperSha256 === undefined ? {} : { updateHelperSha256 }),
    ...(sendHelperSha256 === undefined ? {} : { sendHelperSha256 }),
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
  const inPlace =
    cur?.userPresent &&
    cur.homePresent &&
    cur.tmuxDirPresent &&
    cur.envPresent !== false &&
    cur.serverScriptPresent &&
    cur.gameFilesPresent === true &&
    cur.unitEnabled === true &&
    cur.unitFailed === false &&
    cur.linuxgsmSha256 === parsed.data.linuxgsmSha256 &&
    cur.unitSha256 === parsed.data.unitSha256 &&
    cur.journalHelperSha256 === parsed.data.journalHelperSha256 &&
    cur.journalSudoersSha256 === parsed.data.journalSudoersSha256 &&
    (parsed.data.separateAgent ||
      (cur.sudoersSha256 === parsed.data.sudoersSha256 &&
        cur.updateHelperSha256 === parsed.data.updateHelperSha256 &&
        cur.sendHelperSha256 === parsed.data.sendHelperSha256));

  const step: HostStep = {
    id: "linuxgsm",
    title: inPlace
      ? `Keep bare-metal LinuxGSM runtime (${options.serverScript}) for "${options.app}"`
      : `Install bare-metal LinuxGSM and dependencies (including sudo) for "${options.app}", run ${options.serverScript} auto-install if game files are missing or unfinished (accepts any applicable game EULA), install a read-only journal helper that deploy may run through sudo, then enable and start the service`,
    state: inPlace ? "in-place" : "change",
    scope: "app",
    params: parsed.data,
  };

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings: [],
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
    const scriptParams = {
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
      PURGE_DATA: purge,
    };
    return {
      check: buildScript(
        "linuxgsm.remove.check",
        scriptParams,
        `if [ ! -e "$UNIT_PATH" ] && [ ! -e "$JOURNAL_HELPER_PATH" ] && [ ! -e "$JOURNAL_SUDOERS_PATH" ] && [ ! -e "$SUDOERS_PATH" ] && [ ! -e "$UPDATE_HELPER_PATH" ] && [ ! -e "$SEND_HELPER_PATH" ] && [ ! -e "$ENV_PATH" ]; then
  if [ "$PURGE_DATA" != "1" ] || { [ ! -e "$HOME_DIR" ] && ! id -u "$GAME_USER" >/dev/null 2>&1; }; then
    echo state=in-place
    exit 0
  fi
fi
echo state=change`,
      ),
      apply: buildScript(
        "linuxgsm.remove.apply",
        scriptParams,
        `${FAIL_FUNCTION}
if command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now "$UNIT_NAME" >/dev/null 2>&1 || true
fi
rm -f "$UNIT_PATH" "$JOURNAL_HELPER_PATH" "$JOURNAL_SUDOERS_PATH" "$SUDOERS_PATH" "$UPDATE_HELPER_PATH" "$SEND_HELPER_PATH" "$ENV_PATH"
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
if [ "$PURGE_DATA" = "1" ]; then
  [ ! -L "$HOME_DIR" ] || fail "$HOME_DIR must not be a symlink."
  rm -rf "$HOME_DIR"
  rm -f "$PENDING_INSTALL"
  if id -u "$GAME_USER" >/dev/null 2>&1; then
    userdel "$GAME_USER" >/dev/null 2>&1 || true
  fi
fi`,
      ),
      verify: buildScript(
        "linuxgsm.remove.verify",
        scriptParams,
        `${FAIL_FUNCTION}
[ ! -e "$UNIT_PATH" ] || fail "Systemd unit $UNIT_PATH still exists." 5
[ ! -e "$JOURNAL_HELPER_PATH" ] || fail "Journal helper $JOURNAL_HELPER_PATH still exists." 5
[ ! -e "$JOURNAL_SUDOERS_PATH" ] || fail "Journal sudoers file $JOURNAL_SUDOERS_PATH still exists." 5
[ ! -e "$SUDOERS_PATH" ] || fail "Sudoers file $SUDOERS_PATH still exists." 5
[ ! -e "$UPDATE_HELPER_PATH" ] || fail "Update helper $UPDATE_HELPER_PATH still exists." 5
[ ! -e "$SEND_HELPER_PATH" ] || fail "Send helper $SEND_HELPER_PATH still exists." 5
[ ! -e "$ENV_PATH" ] || fail "Environment file $ENV_PATH still exists." 5
if [ "$PURGE_DATA" = "1" ]; then
  [ ! -e "$HOME_DIR" ] || fail "Game directory $HOME_DIR still exists after purge." 5
  ! id -u "$GAME_USER" >/dev/null 2>&1 || fail "User $GAME_USER still exists after purge." 5
fi`,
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
  const allPkgs = Array.from(new Set([...data.baseAptPackages.split(" "), ...extraPkgs]));
  const needsI386 = allPkgs.some((pkg) => pkg.endsWith(":i386"));

  const unitText = renderLinuxGsmUnit({
    app: data.app,
    serverScript: data.serverScript,
    memoryMb: data.memoryMb,
    cpuQuotaPercent: data.cpuQuotaPercent,
  });
  const journalHelperText = renderLinuxGsmJournalHelper(data.app);
  const journalSudoersText = renderLinuxGsmJournalSudoers(data.app);
  const sudoersText =
    data.agentUser !== undefined && data.console !== undefined
      ? renderLinuxGsmSudoers({
          app: data.app,
          serverScript: data.serverScript,
          agentUser: data.agentUser,
          console: data.console,
        })
      : "";
  const updateHelperText =
    data.agentUser !== undefined ? renderLinuxGsmUpdateHelper(data.app, data.serverScript) : "";
  const sendHelperText =
    data.agentUser !== undefined && data.console === "linuxgsm"
      ? renderLinuxGsmSendHelper(data.app, data.serverScript)
      : "";

  const gameUser = linuxGsmUser(data.app);
  const homeDir = linuxGsmHomeDir(data.app);
  const tmuxDir = linuxGsmTmuxDir(data.app);
  const envPath = linuxGsmEnvPath(data.app);
  const unitName = linuxGsmUnitName(data.app);
  const unitPath = linuxGsmUnitPath(data.app);
  const journalHelperPath = linuxGsmJournalHelperPath(data.app);
  const journalSudoersPath = linuxGsmJournalSudoersPath(data.app);
  const sudoersPath = linuxGsmSudoersPath(data.app);
  const updateHelperPath = linuxGsmUpdateHelperPath(data.app);
  const sendHelperPath = linuxGsmSendHelperPath(data.app);

  const scriptParams = {
    APP: data.app,
    ROOT_DIR: LINUXGSM_ROOT_DIR,
    ETC_DIR: LINUXGSM_ETC_DIR,
    GAME_USER: gameUser,
    HOME_DIR: homeDir,
    PENDING_INSTALL: pendingInstallPath(data.app),
    TMUX_DIR: tmuxDir,
    ENV_PATH: envPath,
    SERVER_SCRIPT: data.serverScript,
    SCRIPT_PATH: `${homeDir}/${data.serverScript}`,
    APT_PACKAGES: allPkgs.join(" "),
    NEEDS_I386: needsI386 ? "1" : "0",
    LINUXGSM_URL: data.linuxgsmUrl,
    LINUXGSM_SHA: data.linuxgsmSha256,
    UNIT_NAME: unitName,
    UNIT_PATH: unitPath,
    UNIT_SHA: data.unitSha256,
    UNIT_B64: Buffer.from(unitText, "utf8").toString("base64"),
    JOURNAL_HELPER_PATH: journalHelperPath,
    JOURNAL_HELPER_SHA: data.journalHelperSha256,
    JOURNAL_HELPER_B64: Buffer.from(journalHelperText, "utf8").toString("base64"),
    SUDOERS_DIR: LINUXGSM_SUDOERS_DIR,
    JOURNAL_SUDOERS_PATH: journalSudoersPath,
    JOURNAL_SUDOERS_SHA: data.journalSudoersSha256,
    JOURNAL_SUDOERS_B64: Buffer.from(journalSudoersText, "utf8").toString("base64"),
    SUDOERS_PATH: sudoersPath,
    SEPARATE_AGENT: data.separateAgent ? "1" : "0",
    SUDOERS_SHA: data.sudoersSha256 ?? "",
    SUDOERS_B64: sudoersText === "" ? "" : Buffer.from(sudoersText, "utf8").toString("base64"),
    SEND_HELPER_DIR: LINUXGSM_LIBEXEC_DIR,
    UPDATE_HELPER_PATH: updateHelperPath,
    UPDATE_HELPER_SHA: data.updateHelperSha256 ?? "",
    UPDATE_HELPER_B64:
      updateHelperText === "" ? "" : Buffer.from(updateHelperText, "utf8").toString("base64"),
    SEND_HELPER_PATH: sendHelperPath,
    SEND_HELPER_SHA: data.sendHelperSha256 ?? "",
    SEND_HELPER_B64:
      sendHelperText === "" ? "" : Buffer.from(sendHelperText, "utf8").toString("base64"),
  };

  return {
    check: buildScript(
      "linuxgsm.install.check",
      scriptParams,
      `${GAME_FILES_PROBE}
ok=1
game_ready || ok=0
# A successful 'stop' is intentional. Only repair missing, disabled or failed units.
systemctl is-enabled --quiet "$UNIT_NAME" 2>/dev/null || ok=0
if systemctl is-failed --quiet "$UNIT_NAME" 2>/dev/null; then ok=0; fi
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
if [ -f "$ENV_PATH" ] && [ ! -L "$ENV_PATH" ]; then
  e_perm=$(stat -c '%u:%g:%a' "$ENV_PATH" 2>/dev/null || echo '')
  [ "$e_perm" = "0:$g_gid:640" ] || ok=0
else
  ok=0
fi
[ -f "$SCRIPT_PATH" ] && [ -x "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] || ok=0
if [ -f "$HOME_DIR/linuxgsm.sh" ] && [ ! -L "$HOME_DIR/linuxgsm.sh" ]; then
  lgsm_sha=$(sha256sum "$HOME_DIR/linuxgsm.sh" | awk '{print $1}')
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
if [ "$SEPARATE_AGENT" != "1" ]; then
if [ -n "$SUDOERS_SHA" ]; then
  if [ -f "$SUDOERS_PATH" ] && [ ! -L "$SUDOERS_PATH" ]; then
    s_sha=$(sha256sum "$SUDOERS_PATH" | awk '{print $1}')
    [ "$s_sha" = "$SUDOERS_SHA" ] || ok=0
  else
    ok=0
  fi
else
  [ ! -e "$SUDOERS_PATH" ] || ok=0
fi
if [ -n "$UPDATE_HELPER_SHA" ]; then
  if [ -f "$UPDATE_HELPER_PATH" ] && [ ! -L "$UPDATE_HELPER_PATH" ]; then
    uh_sha=$(sha256sum "$UPDATE_HELPER_PATH" | awk '{print $1}')
    [ "$uh_sha" = "$UPDATE_HELPER_SHA" ] || ok=0
  else
    ok=0
  fi
else
  [ ! -e "$UPDATE_HELPER_PATH" ] || ok=0
fi
if [ -n "$SEND_HELPER_SHA" ]; then
  if [ -f "$SEND_HELPER_PATH" ] && [ ! -L "$SEND_HELPER_PATH" ]; then
    h_sha=$(sha256sum "$SEND_HELPER_PATH" | awk '{print $1}')
    [ "$h_sha" = "$SEND_HELPER_SHA" ] || ok=0
  else
    ok=0
  fi
else
  [ ! -e "$SEND_HELPER_PATH" ] || ok=0
fi
fi
if [ "$ok" = "1" ]; then
  echo state=in-place
  exit 0
fi
echo state=change`,
    ),
    apply: buildScript(
      "linuxgsm.install.apply",
      scriptParams,
      `${APT_FUNCTIONS}
${GAME_FILES_PROBE}
[ ! -L "$ROOT_DIR" ] || fail "$ROOT_DIR must not be a symlink."
[ ! -L "$HOME_DIR" ] || fail "$HOME_DIR must not be a symlink."
[ ! -L "$ETC_DIR" ] || fail "$ETC_DIR must not be a symlink."
[ ! -L "$ENV_PATH" ] || fail "$ENV_PATH must not be a symlink."
[ ! -L "$PENDING_INSTALL" ] || fail "$PENDING_INSTALL must not be a symlink."
command -v systemctl >/dev/null 2>&1 || fail "LinuxGSM requires systemd. Install systemd before retrying."
# A stopped Compose container can also regain the game ports on the next restart.
if command -v docker >/dev/null 2>&1; then
  containers=$(docker ps -aq --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=app" 2>/dev/null) ||
    fail "Could not check Docker containers for $APP. Check the Docker daemon and retry."
  [ -z "$containers" ] || fail "A Docker app container still exists for $APP. In-place migration is unsupported. Set game.runtime back to docker in opscrew/declared.yaml and run opscrew design again, or back up the game and provision LinuxGSM on a fresh dedicated server."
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
su -s /bin/sh "$GAME_USER" -c 'mkdir -p "$1" && chmod 0700 "$1"' -- opscrew "$TMUX_DIR"
# Root-owned RCON env file lives under /etc/opscrew/gamesrv (not writable by $GAME_USER).
if [ ! -e "$ENV_PATH" ]; then
  install -m 0640 -o root -g "$GAME_USER" /dev/null "$ENV_PATH"
else
  chown -h "root:$GAME_USER" "$ENV_PATH"
  chmod 0640 "$ENV_PATH"
fi

lgsm_dest="$HOME_DIR/linuxgsm.sh"
[ ! -L "$lgsm_dest" ] || fail "$lgsm_dest must not be a symlink."
need_lgsm=1
if [ -f "$lgsm_dest" ] && [ -x "$lgsm_dest" ]; then
  cur_sha=$(sha256sum "$lgsm_dest" | awk '{print $1}')
  if [ "$cur_sha" = "$LINUXGSM_SHA" ]; then
    need_lgsm=0
  fi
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
  su -s /bin/sh "$GAME_USER" -c 'umask 027 && tmp="$1.tmp.$$" && rm -f "$tmp" && cat > "$tmp" && chmod 0750 "$tmp" && mv -f "$tmp" "$1"' -- opscrew "$lgsm_dest" < "$tmp_dir/linuxgsm.sh"
  rm -rf "$tmp_dir"
  trap - EXIT
fi

# Do not adopt another apply's partial download. Only retry the same game's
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
    su -s /bin/bash "$GAME_USER" -c 'cd "$1" && ./linuxgsm.sh "$2"' -- opscrew "$HOME_DIR" "$SERVER_SCRIPT" 9<&- </dev/null >/dev/null 2>&1 ||
      fail "LinuxGSM could not create $SERVER_SCRIPT. Check the launcher name and network access."
  fi
  [ -f "$SCRIPT_PATH" ] && [ -x "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] ||
    fail "LinuxGSM did not create an executable $SCRIPT_PATH. Check the launcher name."
  if [ "$game_files" != present ] || [ -e "$PENDING_INSTALL" ]; then
    if systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null; then
      fail "Stop $UNIT_NAME before retrying the game install. Check $HOME_DIR/serverfiles first."
    fi
    printf '%s\\n' "$SERVER_SCRIPT" | write_file "$PENDING_INSTALL" 0600
    rc=0
    su -s /bin/bash "$GAME_USER" -c 'cd "$1" && TMUX_TMPDIR="$3" exec timeout -k 30s ${INSTALL_TIMEOUT_MINUTES}m ./"$2" auto-install' -- opscrew "$HOME_DIR" "$SERVER_SCRIPT" "$TMUX_DIR" 9<&- </dev/null >/dev/null 2>&1 || rc=$?
    case "$rc" in
      0) ;;
      124|137) fail "LinuxGSM auto-install timed out. Check network access and free space, then retry." ;;
      *) fail "LinuxGSM auto-install failed (exit $rc). Check $HOME_DIR/log and retry." ;;
    esac
    probe_game_files && [ "$game_files" = present ] ||
      fail "LinuxGSM auto-install left no game files. Check $HOME_DIR/log and retry."
    rm -f "$PENDING_INSTALL"
  fi
) 9< "$ETC_DIR"

tmp_unit="$UNIT_PATH.tmp.$$"
rm -f "$tmp_unit"
printf '%s' "$UNIT_B64" | base64 -d > "$tmp_unit"
chown root:root "$tmp_unit"
chmod 0644 "$tmp_unit"
mv -f "$tmp_unit" "$UNIT_PATH"

install -d -m 0755 -o root -g root "$SEND_HELPER_DIR"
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

if [ "$SEPARATE_AGENT" != "1" ]; then
if [ -n "$UPDATE_HELPER_SHA" ]; then
  install -d -m 0755 -o root -g root "$SEND_HELPER_DIR"
  tmp_uhelper="$UPDATE_HELPER_PATH.tmp.$$"
  rm -f "$tmp_uhelper"
  printf '%s' "$UPDATE_HELPER_B64" | base64 -d > "$tmp_uhelper"
  chown root:root "$tmp_uhelper"
  chmod 0755 "$tmp_uhelper"
  mv -f "$tmp_uhelper" "$UPDATE_HELPER_PATH"
else
  rm -f "$UPDATE_HELPER_PATH"
fi

if [ -n "$SEND_HELPER_SHA" ]; then
  install -d -m 0755 -o root -g root "$SEND_HELPER_DIR"
  tmp_helper="$SEND_HELPER_PATH.tmp.$$"
  rm -f "$tmp_helper"
  printf '%s' "$SEND_HELPER_B64" | base64 -d > "$tmp_helper"
  chown root:root "$tmp_helper"
  chmod 0755 "$tmp_helper"
  mv -f "$tmp_helper" "$SEND_HELPER_PATH"
else
  rm -f "$SEND_HELPER_PATH"
fi

if [ -n "$SUDOERS_SHA" ]; then
  tmp_sudo="$SUDOERS_PATH.tmp.$$"
  rm -f "$tmp_sudo"
  printf '%s' "$SUDOERS_B64" | base64 -d > "$tmp_sudo"
  chown root:root "$tmp_sudo"
  chmod 0440 "$tmp_sudo"
  command -v visudo >/dev/null 2>&1 || { rm -f "$tmp_sudo"; fail "visudo is required to validate $SUDOERS_PATH before installing."; }
  visudo -cf "$tmp_sudo" >/dev/null || { rm -f "$tmp_sudo"; fail "Generated sudoers file failed visudo validation."; }
  mv -f "$tmp_sudo" "$SUDOERS_PATH"
else
  rm -f "$SUDOERS_PATH"
fi
fi

systemctl daemon-reload
systemctl enable --now "$UNIT_NAME" || fail "Could not start $UNIT_NAME. Check its journal and retry."`,
    ),
    verify: buildScript(
      "linuxgsm.install.verify",
      scriptParams,
      `${FAIL_FUNCTION}
${GAME_FILES_PROBE}
id -u "$GAME_USER" >/dev/null 2>&1 || fail "Game user $GAME_USER was not created." 5
g_uid=$(id -u "$GAME_USER")
g_gid=$(id -g "$GAME_USER")
[ -d "$HOME_DIR" ] && [ ! -L "$HOME_DIR" ] || fail "Game home $HOME_DIR is missing." 5
[ "$(stat -c '%u:%g:%a' "$HOME_DIR" 2>/dev/null || echo '')" = "$g_uid:$g_gid:750" ] || fail "Game home $HOME_DIR permissions drifted." 5
[ -d "$TMUX_DIR" ] && [ ! -L "$TMUX_DIR" ] || fail "Game tmux dir $TMUX_DIR is missing." 5
[ "$(stat -c '%u:%g:%a' "$TMUX_DIR" 2>/dev/null || echo '')" = "$g_uid:$g_gid:700" ] || fail "Game tmux dir $TMUX_DIR permissions drifted." 5
[ -f "$ENV_PATH" ] && [ ! -L "$ENV_PATH" ] || fail "Game env file $ENV_PATH is missing." 5
[ "$(stat -c '%u:%g:%a' "$ENV_PATH" 2>/dev/null || echo '')" = "0:$g_gid:640" ] || fail "Game env file $ENV_PATH permissions drifted." 5
[ -f "$HOME_DIR/linuxgsm.sh" ] && [ ! -L "$HOME_DIR/linuxgsm.sh" ] || fail "linuxgsm.sh is missing." 5
actual_lgsm=$(sha256sum "$HOME_DIR/linuxgsm.sh" | awk '{print $1}')
[ "$actual_lgsm" = "$LINUXGSM_SHA" ] || fail "linuxgsm.sh SHA-256 mismatch ($actual_lgsm != $LINUXGSM_SHA)." 5
[ -f "$SCRIPT_PATH" ] && [ -x "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] || fail "LinuxGSM server script $SCRIPT_PATH is missing." 5
game_ready || fail "LinuxGSM game files are missing or incomplete. Check $HOME_DIR/log and retry." 5
systemctl is-active --quiet "$UNIT_NAME" || fail "$UNIT_NAME is not running. Check its journal and retry." 5
[ -f "$UNIT_PATH" ] && [ ! -L "$UNIT_PATH" ] || fail "Systemd unit $UNIT_PATH is missing." 5
actual_unit=$(sha256sum "$UNIT_PATH" | awk '{print $1}')
[ "$actual_unit" = "$UNIT_SHA" ] || fail "Systemd unit SHA-256 mismatch ($actual_unit != $UNIT_SHA)." 5
[ -f "$JOURNAL_HELPER_PATH" ] && [ ! -L "$JOURNAL_HELPER_PATH" ] || fail "Journal helper $JOURNAL_HELPER_PATH is missing." 5
actual_jhelper=$(sha256sum "$JOURNAL_HELPER_PATH" | awk '{print $1}')
[ "$actual_jhelper" = "$JOURNAL_HELPER_SHA" ] || fail "Journal helper SHA-256 mismatch ($actual_jhelper != $JOURNAL_HELPER_SHA)." 5
[ -f "$JOURNAL_SUDOERS_PATH" ] && [ ! -L "$JOURNAL_SUDOERS_PATH" ] || fail "Journal sudoers file $JOURNAL_SUDOERS_PATH is missing." 5
actual_jsudo=$(sha256sum "$JOURNAL_SUDOERS_PATH" | awk '{print $1}')
[ "$actual_jsudo" = "$JOURNAL_SUDOERS_SHA" ] || fail "Journal sudoers SHA-256 mismatch ($actual_jsudo != $JOURNAL_SUDOERS_SHA)." 5
if [ -n "$SUDOERS_SHA" ]; then
  [ -f "$SUDOERS_PATH" ] && [ ! -L "$SUDOERS_PATH" ] || fail "Sudoers file $SUDOERS_PATH is missing." 5
  actual_sudo=$(sha256sum "$SUDOERS_PATH" | awk '{print $1}')
  [ "$actual_sudo" = "$SUDOERS_SHA" ] || fail "Sudoers SHA-256 mismatch ($actual_sudo != $SUDOERS_SHA)." 5
fi
if [ -n "$UPDATE_HELPER_SHA" ]; then
  [ -f "$UPDATE_HELPER_PATH" ] && [ ! -L "$UPDATE_HELPER_PATH" ] || fail "Update helper $UPDATE_HELPER_PATH is missing." 5
  actual_uhelper=$(sha256sum "$UPDATE_HELPER_PATH" | awk '{print $1}')
  [ "$actual_uhelper" = "$UPDATE_HELPER_SHA" ] || fail "Update helper SHA-256 mismatch ($actual_uhelper != $UPDATE_HELPER_SHA)." 5
fi
if [ -n "$SEND_HELPER_SHA" ]; then
  [ -f "$SEND_HELPER_PATH" ] && [ ! -L "$SEND_HELPER_PATH" ] || fail "Send helper $SEND_HELPER_PATH is missing." 5
  actual_helper=$(sha256sum "$SEND_HELPER_PATH" | awk '{print $1}')
  [ "$actual_helper" = "$SEND_HELPER_SHA" ] || fail "Send helper SHA-256 mismatch ($actual_helper != $SEND_HELPER_SHA)." 5
fi`,
    ),
    doing: `installing bare-metal LinuxGSM runtime (${data.serverScript}) for ${data.app}`,
    // Allow time for apt, bootstrapping and service startup beyond the remote download limit.
    timeoutMs: (INSTALL_TIMEOUT_MINUTES + 30) * 60_000,
  };
}
