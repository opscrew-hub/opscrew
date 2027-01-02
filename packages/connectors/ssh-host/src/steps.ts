// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell and Go templates, not JavaScript templates.
/**
 * Fixed shell templates for every host step. Each step has a read-only `check` (prints
 * `state=in-place|change` and the current values as `prev.<key>=<value>`), an `apply`, and a
 * `verify` that proves the change took effect. Parameters are validated here and shell-quoted by
 * `buildScript`; secrets never appear in a script, they arrive on stdin.
 */
import { IPV6_APPROVED_FILE, publicNetworkShell, STORAGE_PUBLIC_NETWORK } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex, upperFirst } from "@opscrew/core";
import { z } from "zod";
import {
  alloySecretReadLines,
  alloySecretWriteLines,
  COMPOSE_HELPERS,
  IDS_HELPER,
} from "./addon-helpers";
import { AdminPortsRemoveParams, adminPortRules } from "./admin-ports";
import { sharedAlloyRemoveScripts, sharedAlloyScripts } from "./alloy-shared";
import { autoscaleStepScripts } from "./autoscale";
import { autoscalePoolStepScripts } from "./autoscale-pool";
import { canaryRolloutStepScripts } from "./canary";
import {
  ADDON_NAMES,
  ADDON_PROJECTS,
  ADDONS_ROOT,
  type AddonKind,
  ALLOY_DESTINATIONS,
  ALLOY_DESTINATIONS_FILE,
  ALLOY_POSTGRES_HOST_FILE,
  ALLOY_SECRET_FILES,
  APP_RECORDS_DIR,
  APT_LOG,
  AUTO_UPGRADES_FILE,
  addonDir,
  appDirs,
  BACKUP_DIR,
  BESZEL_TOKEN_PLACEHOLDER,
  CADDY_FORCED_RELOAD,
  CADDY_RELOAD,
  CHECK_KEY_LINE_RE,
  checkKeyComment,
  checkKeyLine,
  DEAD_MAN_DIR,
  DOCKER_DAEMON_JSON,
  DOCKER_DAEMON_JSON_PATH,
  DOCKER_PACKAGES,
  DRILL_DIR,
  DRILL_FIND,
  DRILL_LIMIT_SECONDS,
  DRILL_RECIPE,
  DRILL_SCHEDULE_FILE,
  DRILL_VALUES,
  drillCronLine,
  drillProject,
  drillScheduleTag,
  ECDSA_HOST_KEY_TYPES,
  EDGE_DIR,
  EDGE_PROJECT,
  EMPTY_MASK,
  FAIL2BAN_JAIL_PATH,
  fail2banJail,
  GAME_DATA_ENTRIES,
  GRAFANA_ADMIN_CREDENTIAL,
  MAX_RECIPE_FILE_BYTES,
  MAX_STACK_FILE_BYTES,
  MIN_DOCKER_MAJOR,
  MODULI_FILTER,
  maskFilePath,
  nextTunnelDir,
  OLD_CHECK_KEY_LINE_RE,
  OPSCREW_DIR,
  PLATFORM_RUNNER_FILE,
  PORTAINER_DIR,
  PORTAINER_PORT,
  PORTAINER_PROJECT,
  PREVIEW_COMMAND_FILE,
  PREVIEW_KEY_LINE_RE,
  previewCommand,
  previewCronLine,
  previewKeyComment,
  previewKeyLine,
  READY_FLAG,
  RECIPE_LEFT_OUT,
  RECIPE_LEFT_OUT_FIND,
  RECORD_PATH,
  RUNNERS_DIR,
  runnerDir,
  runnerUnit,
  runtimeFilePath,
  SHARED_DIRS,
  SNAPSHOTS_NAME,
  SSHD_BACKUP,
  SSHD_DROP_IN,
  SSHD_HEADER,
  SSHD_MODULI,
  SSHD_MODULI_FILE,
  STORAGE_CHECK_PREFIX,
  STORAGE_ROOT_ERE,
  SYSCTL_FILE,
  snapshotScheduleTag,
  sshdDropIn,
  tunnelDir,
  tunnelProject,
  UFW_ADMIN_PAGE_COMMENT,
  UFW_NETWORK_COMMENT,
  UFW_NETWORK_LOCAL_COMMENT,
  UFW_NETWORK_SSH_COMMENT,
  UFW_PUBLIC_PORT_COMMENT,
  UFW_SSH_COMMENT,
  UFW_WEB_COMMENT,
  UNLOCK_KEY_LINE_RE,
  unlockKeyComment,
  unlockKeyLine,
  WEB_RULES,
} from "./constants";
import { COPY_CONTROL_KEY_LINE_RE, copyControlStepScripts } from "./copy-control";
import { crashLoopStepScripts } from "./crash-loop";
import { dataCryptStepScripts } from "./crypt";
import {
  CRYPT_TMPFILES_PATH,
  cryptConfigPath,
  cryptFilePath,
  cryptLockPath,
  cryptMapperName,
  cryptMountPoint,
  cryptSudoersPath,
  cryptUnitName,
  cryptUnitPath,
  cryptUnlockedMarker,
} from "./crypt-files";
import { removeMountPoint } from "./crypt-move";
import {
  DATA_VOLUME_FSTAB_OPTIONS,
  DATA_VOLUME_GROW_SLACK,
  DATA_VOLUME_LABEL,
  DATA_VOLUME_MARKER_FILE,
  type DataVolumeParams,
  DataVolumeParamsSchema,
  dataVolumeMarker,
  GIB,
} from "./data-volume";
import { deploySecretsStepScripts } from "./deploy-secrets";
import {
  DNS_UPDATER_CONFIG_DIR,
  DNS_UPDATER_PRIVATE_STATE_DIR,
  DNS_UPDATER_SCRIPT,
  DNS_UPDATER_SERVICE_TEXT,
  DNS_UPDATER_SERVICE_UNIT,
  DNS_UPDATER_STATE_DIR,
  DNS_UPDATER_TIMER_TEXT,
  DNS_UPDATER_TIMER_UNIT,
  DNS_UPDATER_VERSION,
  dnsUpdaterConfig,
  dnsUpdaterConfigText,
  dnsUpdaterService,
  dnsUpdaterTimer,
  renderDnsUpdaterScript,
} from "./dns-updater";
import { dnssrvAcmeTlsStepScripts } from "./dnssrv-acme-tls";
import type { AppRecord } from "./facts";
import { gameAgentStepScripts } from "./game-agent";
import { gameMigrateStepScripts } from "./game-migrate";
import { giteaStepScripts } from "./gitea";
import { GrantParamsSchema, grantEngine } from "./grant";
import { headscaleStepScripts } from "./headscale";
import { linuxGsmStepScripts } from "./linuxgsm";
import { steamGuardStepScripts } from "./linuxgsm-steam-plan";
import { mailcowStepScripts } from "./mailcow";
import { mailcowDataStepScripts } from "./mailcow-data";
import { nativeAgentScripts } from "./native-game-agent";
import {
  DOCKER_POOLS,
  hostAddress,
  NETWORK_DROP_IN,
  NetworkInterfaceSchema,
  NetworkStepFieldsSchema,
  networkConfig,
  networkConfigPath,
  networkDropIn,
  networkKeyPath,
  networkPeerSections,
  networkPort,
  networkPskDir,
  networkSyncPath,
  networkUnit,
  WIREGUARD_DIR,
} from "./network";
import {
  FilterInterfaceSchema,
  NETWORK_FILTER_SCRIPT_PREFIX,
  NETWORK_FILTER_UNIT,
  NETWORK_FILTER_UNIT_TEXT,
  NetworkFilterFieldsSchema,
  networkFilterChain,
  networkFilterDropIn,
  networkFilterDropInPath,
  networkFilterScript,
  networkFilterScriptPath,
  networkFilterService,
} from "./network-filter";
import { canonicalIpv4Cidr, canonicalSshSource } from "./parse";
import { PLATFORM_RUNNER_KINDS, platformRunnerUnitText } from "./platform-runner";
import { poolControllerStepScripts } from "./pool-controller";
import { poolRehearsalStepScripts } from "./pool-rehearsal";
import { poolRemovalStepScripts } from "./pool-removal";
import { postgresColdFenceScripts } from "./postgres-cold-fence";
import {
  PRIVATE_INTERFACE_FILE,
  PRIVATE_INTERFACE_FUNCTIONS,
  PrivateInterfaceParamsSchema,
  privateInterfaceFile,
} from "./private-interface";
import { PINNED_IMAGE_RE } from "./privilege";
import { networkSshRule, PublicSshFieldsSchema, publicSshRules } from "./public-ssh";
import { runnerSopsScripts } from "./runner-sops";
import { runnerUnitText } from "./runner-unit";
import {
  SERVER_FIREWALL_FUNCTIONS,
  SERVER_FIREWALL_NETWORKS_FILE,
  SERVER_FIREWALL_RULES,
  SERVER_FIREWALL_SERVICE,
  ServerFirewallFieldsSchema,
  ServerFirewallPublicPortSchema,
  serverFirewallListing,
  serverFirewallNetworksJson,
  serverFirewallRulesFile,
} from "./server-firewall";
import { APT_FUNCTIONS, buildScript, type ScriptParams, shellQuote } from "./shell";
import {
  SSH_FIREWALL_FUNCTIONS,
  SSH_FIREWALL_RULES,
  SSH_FIREWALL_SERVICE,
  SSH_FIREWALL_TABLE,
  SSH_FIREWALL_UNIT,
  SSH_FIREWALL_UNIT_TEXT,
  sshFirewallListing,
  sshFirewallRules,
  sshSources,
} from "./ssh-firewall";
import {
  STORAGE_DROP_IN,
  STORAGE_EDGE_DIR,
  STORAGE_EDGE_NETWORK,
  STORAGE_EDGE_PROJECT,
  STORAGE_GROUP,
  STORAGE_KEYS_FILE,
  STORAGE_KEYS_FOLDER,
  STORAGE_OWNER_FILE,
  STORAGE_SFTP_USER,
  type StorageParams,
  StorageParamsSchema,
  StorageRootSchema,
} from "./storage";
import { tailscaleMeshStepScripts } from "./tailscale";
import { isTuningStep, tuningStepScripts } from "./tuning";
import {
  type AccessMode,
  AccessModeSchema,
  AddonFileNameSchema,
  AppNameSchema,
  ComposeTextSchema,
  DesiredPlatformRunnerSchema,
  DesiredRunnerSchema,
  EnvNameSchema,
  type HomeMode,
  HostnameSchema,
  type HostPlan,
  type HostStep,
  type HostStepId,
  PortainerVersionSchema,
  ProjectIdSchema,
  RecipePathSchema,
  RepositoryNameSchema,
  RepositoryUrlSchema,
  type SecretName,
  ServerNameSchema,
  ServiceNameSchema,
  StackPathSchema,
  spaceList,
  TunnelIdSchema,
  textUpTo,
} from "./types";
import {
  renderUptimeReportScript,
  UPTIME_REPORT_CONFIG_DIR,
  UPTIME_REPORT_SCRIPT,
  UPTIME_REPORT_SERVICE_TEXT,
  UPTIME_REPORT_SERVICE_UNIT,
  UPTIME_REPORT_STATE_DIR,
  UPTIME_REPORT_TIMER_TEXT,
  UPTIME_REPORT_TIMER_UNIT,
  UPTIME_REPORT_USER,
  UPTIME_REPORT_VERSION,
  UptimeReportParamsSchema,
  uptimeReportConfigText,
  uptimeReportService,
  uptimeReportTimer,
} from "./uptime-report";
import {
  dockerBackendCheck,
  sortedIpv6Networks,
  sortedNetworks,
  WEB_FILTER_BACKEND_CHECK,
  WEB_FILTER_CHAIN,
  WEB_FILTER_DROP_IN,
  WEB_FILTER_DROP_IN_TEXT,
  WEB_FILTER_FUNCTIONS,
  WEB_FILTER_IPV6_FUNCTIONS,
  WEB_FILTER_NFT_DROP_IN,
  WEB_FILTER_NFT_DROP_IN_TEXT,
  WEB_FILTER_SCRIPT,
  WEB_FILTER_SERVICE,
  WEB_FILTER_TABLE,
  WEB_FILTER_UNIT,
  WEB_FILTER_UNIT_TEXT,
  webFilterScript,
} from "./web-filter";

/** Steps whose change can cut SSH access; they run under the dead-man switch. */
export type GuardedStep = "sshd" | "ufw" | "ssh-firewall" | "server-firewall" | "private-interface";

export interface StepScripts {
  /** Read-only: prints `state=in-place|change` and `prev.<key>=<value>` lines. */
  check: string;
  /** Changes that cannot cut access (package installs), run before the dead-man is armed. */
  preApply?: string;
  /**
   * Fetches what the apply installs, as the user the apply runs as, before the step asks the Git
   * platform for anything: a failed download leaves the platform and the server as they were.
   */
  download?: string;
  /** Takes the download away again, when the Git platform gives nothing to install it with. */
  discard?: string;
  apply: string;
  /**
   * The step writes down on the server itself what was there before, for more changes than the
   * first, so the host record holds nothing of it.
   */
  keepsOwnRecord?: true;
  /** Exits 0 when the step's end state holds. */
  verify: string;
  /** Runs after the dead-man is cancelled (package removals). */
  postApply?: string;
  /**
   * Shell lines that save the current state and write `<DEAD_MAN_DIR>/<step>.undo.sh`, with the
   * parameters they use.
   */
  deadMan?: { step: GuardedStep; capture: string; params: ScriptParams };
  /**
   * Secrets the apply script reads from stdin, one line each in this order (the Beszel hub's key
   * as one line of base64; its public half is the plan's `hubKey`). `required`: the step fails
   * without them.
   */
  secrets?: { names: readonly SecretName[]; required: boolean };
  /**
   * Plan text the apply script reads from stdin after its secrets, too large for the script
   * itself: the monitoring stack's files, one line of base64 each. Never a secret.
   */
  payload?: string;
  /** The GitHub runner token the apply script reads from stdin, fetched when the step runs. */
  runnerToken?: "registration" | "remove";
  /**
   * What the step asks of the Git platform's API while it runs (`ApplyOptions.platformRunner`):
   * `register`, whose secrets the apply script reads from stdin (the token, the id and the UUID, a
   * line each), or `remove`, before the apply script takes the runner off the server.
   */
  platformRunner?:
    | { call: "register"; app: string; name: string; label: string; id?: number }
    | { call: "remove"; app: string; id?: number };
  /**
   * The check, apply and verify run as the deploy user: through `runuser` when the step runs as
   * root, as the login itself otherwise (the deploy user, on a server OpsCrew created). The pre-
   * and post-apply scripts run as the step does.
   */
  asDeploy?: true;
  /**
   * The apply checks its own end state and `verify` is not run: a second app's removal of its own
   * deploy key line, after which the login it runs as no longer works (030).
   */
  verifiedInApply?: true;
  /** What the step does, for error messages ("installing Docker"). */
  doing: string;
  timeoutMs: number;
}

const MINUTE = 60_000;

function invalid(step: HostStep, detail: string): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `The host plan's "${step.id}" step has invalid parameters (${detail}).`,
    { hint: "Run opscrew provision again to make a fresh host plan." },
  );
}

function params<T extends z.ZodType>(step: HostStep, schema: T): z.infer<T> {
  const parsed = schema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalid(step, `${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

const PortsSchema = z.string().regex(/^\d{1,5}( \d{1,5})*$/);
const RulesSchema = z.string().regex(/^(\d{1,5}\/(tcp|udp)( \d{1,5}\/(tcp|udp))*)?$/);

/** Words of a space-separated parameter, each checked by `schema`. */
const words = <T extends z.ZodString>(schema: T) => spaceList.pipe(z.array(schema));

/** What a step's check, apply and verify are made of, and the rest of its {@link StepScripts}. */
type StepSpec = Omit<StepScripts, "check" | "apply" | "verify"> & {
  /** The scripts' name after `# opscrew-host:` (`sshd`, `ufw.undo`, ...). */
  name: string;
  params: ScriptParams;
  /** Shell functions all three scripts use. */
  helpers?: string;
  /** Body of `verify_state`: succeeds when the step's end state holds. */
  verify: string;
  /** Check lines that print the current values as `prev.<key>=<value>`. */
  snapshot?: string;
  apply: string;
  /** What the verify script says when the end state does not hold. */
  failed: string;
  /**
   * The step's `rewrite` parameter: a secret it writes is new, which `verify_state` cannot see
   * (it never reads a secret), so the check prints `state=change` and the apply writes it.
   */
  rewrite?: boolean;
};

/** A step's `rewrite` parameter, bound into the plan's hash with the others (see `StepSpec`). */
const RewriteParams = z.object({ rewrite: z.literal(true).optional() });

/**
 * A step's scripts from one spec: the read-only check (the snapshot, then `state=in-place` when
 * `verify_state` holds, unless `rewrite`), the apply and the verify, with the same parameters and
 * helpers.
 */
function scripts({
  name,
  params,
  helpers = "",
  verify,
  snapshot = "",
  apply,
  failed,
  rewrite = false,
  ...rest
}: StepSpec): StepScripts {
  return {
    check: buildScript(
      `${name}.check`,
      rewrite ? { ...params, REWRITE: true } : params,
      `${APT_FUNCTIONS}
${helpers}
verify_state() {
${verify}
}
${snapshot}
${
  rewrite
    ? `# REWRITE: a secret the step writes is new, so the apply writes it even when the rest is in place.
echo state=change`
    : "if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi"
}`,
      { tolerant: true },
    ),
    apply: applyScript(name, params, helpers, apply),
    verify: buildScript(
      `${name}.verify`,
      { ...params, VERIFY_FAILED: failed },
      `${APT_FUNCTIONS}
${helpers}
verify_state() {
${verify}
}
verify_state || fail "$VERIFY_FAILED" 5`,
    ),
    ...rest,
  };
}

/**
 * A changing script. It ignores SIGHUP and SIGPIPE, so a dropped SSH session never stops it
 * half-way (apt and dpkg keep going; their output goes to a log file, not the session).
 */
function applyScript(name: string, p: ScriptParams, helpers: string, body: string) {
  return buildScript(`${name}.apply`, p, `trap '' HUP PIPE\n${APT_FUNCTIONS}\n${helpers}\n${body}`);
}

function base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

// ---------------------------------------------------------------------------------------------
// package-repair: finish an interrupted dpkg run before anything else uses apt

function packageRepairScripts(): StepScripts {
  return scripts({
    name: "package-repair",
    params: { UPDATES: "/var/lib/dpkg/updates" },
    verify: `  [ -z "$(ls -A "$UPDATES" 2>/dev/null)" ]`,
    snapshot: "echo prev.interrupted=true",
    apply: `install -d -m 0700 "$(dirname '${APT_LOG}')"
# Another apt run may still hold the lock (for example the one that was interrupted): wait for it.
i=0
# Never waits on a conffile question or reads the session's stdin.
until dpkg --force-confdef --force-confold --configure -a </dev/null >>'${APT_LOG}' 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then
    tail -n 5 '${APT_LOG}' >&2 || true
    fail 'dpkg --configure -a did not finish; look at ${APT_LOG} on the server.'
  fi
  sleep 5
done`,
    failed: "dpkg still reports an interrupted run.",
    doing: "finishing the interrupted package installation",
    timeoutMs: 10 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// docker

const DockerParams = z.object({
  distro: z.enum(["ubuntu", "debian"]),
  action: z.enum(["install", "upgrade", "plugins", "start"]),
  /** The upgrade of a game's Docker (#653): the engine must be at least this afterwards. */
  minVersion: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/)
    .optional(),
});

/** Packages each Docker action installs: plugins and start never touch the running engine. */
const DOCKER_ACTION_PACKAGES = {
  install: DOCKER_PACKAGES,
  upgrade: DOCKER_PACKAGES,
  plugins: "docker-buildx-plugin docker-compose-plugin",
  start: "",
} as const;

function dockerScripts(step: HostStep): StepScripts {
  const p = params(step, DockerParams);
  const min = p.minVersion;
  return scripts({
    name: "docker",
    params: {
      DISTRO: p.distro,
      MIN_MAJOR: MIN_DOCKER_MAJOR,
      PACKAGES: DOCKER_ACTION_PACKAGES[p.action],
      ...(min === undefined ? {} : { MIN_VERSION: min }),
    },
    helpers: `${
      min === undefined
        ? ""
        : `# Both the installed package and the daemon that runs are MIN_VERSION or newer.
engine_new() {
  v=$(dpkg-query -W -f='\${Version}' docker-ce 2>/dev/null) || return 1
  dpkg --compare-versions "$(printf '%s' "$v" | sed -e 's/^[0-9]*://')" ge "$MIN_VERSION"
}
daemon_new() {
  v=$(docker version --format '{{.Server.Version}}' 2>/dev/null) || return 1
  [ -n "$v" ] && dpkg --compare-versions "$v" ge "$MIN_VERSION"
}
`
    }docker_major() {
  v=$(dpkg-query -W -f='\${Version}' docker-ce 2>/dev/null) || return 1
  printf '%s' "$v" | sed -e 's/^[0-9]*://' -e 's/^\\([0-9]*\\).*/\\1/'
}`,
    verify: `  major=$(docker_major) || return 1
  [ -n "$major" ] && [ "$major" -ge "$MIN_MAJOR" ] || return 1
  is_installed docker-compose-plugin || return 1
  is_installed docker-buildx-plugin || return 1
  systemctl is-active --quiet docker || return 1
  docker version --format '{{.Server.Version}}' >/dev/null 2>&1 || return 1${min === undefined ? "" : "\n  engine_new && daemon_new || return 1"}`,
    snapshot: `v=$(dpkg-query -W -f='\${Version}' docker-ce 2>/dev/null) || v=''
echo "prev.engine=\${v:-absent}"
if grep -qs 'download.docker.com' /etc/apt/sources.list /etc/apt/sources.list.d/*; then echo prev.repository=present; else echo prev.repository=absent; fi`,
    apply: `. /etc/os-release
[ "\${ID:-}" = "$DISTRO" ] || fail "This server no longer runs $DISTRO; inspect it again."
codename="\${UBUNTU_CODENAME:-\${VERSION_CODENAME:-}}"
[ -n "$codename" ] || fail 'OpsCrew could not read the release codename from /etc/os-release.'
SOURCES=/etc/apt/sources.list.d/docker.sources
KEY=/etc/apt/keyrings/docker.asc
KEY_OLD=/etc/apt/keyrings/.docker.asc.opscrew-old
added_sources=no
added_key=no
# A failed install never leaves apt pointing at a repository OpsCrew just added, and a key that
# was there before comes back as it was.
undo_repo() {
  if [ "$added_sources" = yes ]; then rm -f "$SOURCES"; fi
  if [ "$added_key" = yes ]; then rm -f "$KEY"
  elif [ -e "$KEY_OLD" ]; then mv -f "$KEY_OLD" "$KEY"; fi
  if [ "$added_sources" = yes ]; then apt_get update >/dev/null 2>&1 || true; fi
}
if [ -n "$PACKAGES" ]; then
  if ! grep -qs 'download.docker.com' /etc/apt/sources.list /etc/apt/sources.list.d/*; then
    # Docker's apt repository, as Docker documents it (never the convenience script).
    apt_get update || fail 'apt-get update failed before OpsCrew changed anything; see ${APT_LOG} on the server.'
    apt_get install ca-certificates curl || fail 'Installing ca-certificates and curl failed; see ${APT_LOG} on the server.'
    install -m 0755 -d /etc/apt/keyrings
    # Downloaded beside the key and renamed only once complete: an existing key is never cut short.
    tmpkey=$(mktemp /etc/apt/keyrings/.docker.XXXXXX)
    if ! curl -fsSL "https://download.docker.com/linux/$DISTRO/gpg" -o "$tmpkey"; then
      rm -f "$tmpkey"
      fail "OpsCrew could not download Docker's signing key from download.docker.com; nothing was installed."
    fi
    chmod a+r "$tmpkey"
    if [ -e "$KEY" ]; then cp -p "$KEY" "$KEY_OLD"; else added_key=yes; fi
    mv -f "$tmpkey" "$KEY"
    arch=$(dpkg --print-architecture)
    added_sources=yes
    printf '%s\\n' 'Types: deb' "URIs: https://download.docker.com/linux/$DISTRO" "Suites: $codename" 'Components: stable' "Architectures: $arch" "Signed-By: $KEY" > "$SOURCES"
    chmod 0644 "$SOURCES"
  fi
  if ! apt_get update; then
    undo_repo
    fail "apt-get update failed with Docker's repository, so OpsCrew removed what it added; see ${APT_LOG} on the server."
  fi
  # shellcheck disable=SC2086 # PACKAGES is a fixed, space-separated list.
  if ! apt_get install $PACKAGES; then
    undo_repo
    fail "Installing Docker failed, so OpsCrew removed the repository it added; see ${APT_LOG} on the server."
  fi
  rm -f "$KEY_OLD"
fi
systemctl enable --now docker
major=$(docker_major) || major=0
[ "\${major:-0}" -ge "$MIN_MAJOR" ] || fail "Docker's repository did not offer Docker Engine $MIN_MAJOR or newer for this release."${
      min === undefined
        ? ""
        : `
engine_new || fail "Docker Engine is still older than $MIN_VERSION: Docker's repository did not offer a newer one for this release, or the server keeps its version (see apt-mark showhold and /etc/apt/preferences.d)."
daemon_new || systemctl restart docker`
    }`,
    failed: `Docker Engine ${min ?? MIN_DOCKER_MAJOR} or newer with the Compose plugin is not running after the install.`,
    doing: "installing Docker Engine",
    timeoutMs: 30 * MINUTE,
  });
}

/** Docker is never removed by OpsCrew: other software may use it. */
function dockerUndoScripts(): StepScripts {
  const noop = buildScript("docker.keep", {}, "exit 0");
  return {
    check: buildScript("docker.keep.check", {}, "echo state=in-place", { tolerant: true }),
    apply: noop,
    verify: noop,
    doing: "keeping Docker",
    timeoutMs: MINUTE,
  };
}

// ---------------------------------------------------------------------------------------------
// deploy-user

/** One public key line (`type base64 [comment]`). */
const PublicKeySchema = z.string().regex(/^[a-z0-9@.-]+ [A-Za-z0-9+/]+={0,3}( [^\r\n\0]{0,200})?$/);

/**
 * GNU grep expands nested interval counts for both paths in each version of the check command.
 * Keep the same anchored grammar, with awk counting the segments and their lengths in one pass.
 * ENVIRON passes the ERE literally, without a second round of backslash processing by awk -v.
 */
const KEEP_RE =
  `${CHECK_KEY_LINE_RE}|${OLD_CHECK_KEY_LINE_RE}|${PREVIEW_KEY_LINE_RE}|${COPY_CONTROL_KEY_LINE_RE}|${UNLOCK_KEY_LINE_RE}`.replaceAll(
    STORAGE_ROOT_ERE,
    "(/[A-Za-z0-9_-][A-Za-z0-9._-]*)+",
  );
const KEY_FILTER = `key_lines() {
  KEEP_RE="$KEEP_RE" awk -v want="$1" '
    BEGIN { re = ENVIRON["KEEP_RE"]; prefix = "restrict,command=\\"${STORAGE_CHECK_PREFIX}" }
    {
      keep = ($0 ~ re)
      if (keep && index($0, prefix) == 1) {
        # After the prefix: <path> && df -P -B1 <path> | ...
        split(substr($0, length(prefix) + 1), fields, " ")
        paths[1] = fields[1]
        paths[2] = fields[6]
        for (p in paths) {
          # The leading slash makes part[1] empty.
          n = split(paths[p], part, "/")
          if (n < 2 || n - 1 > 32) keep = 0
          for (i = 2; i <= n; i++) if (length(part[i]) > 255) keep = 0
        }
      }
      if ((want == "keep") == keep) print
    }' "$2"
}`;

const DeployKeysParams = z.object({
  user: z.literal("deploy"),
  /** The deploy keys of the apps on the server, one per line: exactly what authorized_keys holds. */
  keys: z
    .string()
    .refine((keys) => keys.split("\n").every((key) => PublicKeySchema.safeParse(key).success), {
      message: "must be public key lines",
    }),
});

/**
 * `deploy-key` (setup and teardown): the deploy user's authorized_keys holds exactly the deploy
 * keys of the apps on the server, so a removed app's key or an old key stops working. The
 * scheduled check's key in OpsCrew's form (`check-key`, which can run only OpsCrew's fixed read-only command) and a preview
 * environment's key (`previews`, which can run only its preview command) stay.
 */
function deployKeyScripts(step: HostStep): StepScripts {
  const p = params(step, DeployKeysParams);
  const keys = `${p.keys}\n`;
  return scripts({
    name: "deploy-key",
    params: {
      USER_NAME: p.user,
      KEYS_B64: base64(keys),
      KEYS_SHA256: sha256Hex(keys),
      KEEP_RE,
    },
    helpers: `${KEY_FILTER}
user_home() { getent passwd "$USER_NAME" | cut -d: -f6; }`,
    verify: `  getent passwd "$USER_NAME" >/dev/null 2>&1 || return 1
  home=$(user_home)
  [ -f "$home/.ssh/authorized_keys" ] && [ ! -L "$home/.ssh/authorized_keys" ] || return 1
  [ "$(key_lines other "$home/.ssh/authorized_keys" | sha256sum | cut -d ' ' -f 1)" = "$KEYS_SHA256" ]`,
    apply: `getent passwd "$USER_NAME" >/dev/null 2>&1 || fail "The $USER_NAME user is missing; OpsCrew creates it first."
home=$(user_home)
if [ -z "$home" ] || [ "$home" = / ]; then fail "The $USER_NAME user has no home directory."; fi
if [ -L "$home/.ssh" ]; then fail "$home/.ssh is a symbolic link; OpsCrew does not follow it."; fi
install -d -m 0700 -o "$USER_NAME" -g "$USER_NAME" "$home/.ssh"
keys="$home/.ssh/authorized_keys"
if [ -L "$keys" ]; then fail "$keys is a symbolic link; OpsCrew does not follow it."; fi
# OpsCrew created this user: its keys file holds exactly the deploy keys of the apps on the
# server, so an old deploy key, or the key of an app that was removed, stops working. The
# scheduled check's key, which can run only OpsCrew's fixed read-only command, and a preview
# key, which can run only its preview command, are not an app's: they stay.
kept=''
if [ -f "$keys" ]; then
  kept=$(key_lines keep "$keys") || fail "OpsCrew could not read the deploy keys, so it changed nothing."
fi
{
  printf '%s' "$KEYS_B64" | base64 -d
  if [ -n "$kept" ]; then printf '%s\\n' "$kept"; fi
} | write_file "$keys" 0600 "$USER_NAME:$USER_NAME"`,
    failed: "The deploy user does not have the planned deploy keys after the change.",
    doing: "writing the deploy user's keys",
    timeoutMs: 2 * MINUTE,
  });
}

const AppKeysParams = z.object({
  user: z.literal("deploy"),
  runAs: z.literal("login"),
  /** The app's key lines, one per line, at most its key and a rotation's old one; "" removes them. */
  keys: z
    .string()
    .refine(
      (keys) =>
        keys === "" ||
        (keys.split("\n").length <= 2 &&
          keys.split("\n").every((key) => PublicKeySchema.safeParse(key).success)),
      { message: "must be at most two public key lines" },
    ),
  /** The keys (the base64 word of a line) whose lines are the app's, space-separated. */
  drop: z.string().regex(/^[A-Za-z0-9+/]+={0,3}( [A-Za-z0-9+/]+={0,3})*$/),
  /** The SHA-256 of the key lines inspection read besides the app's (see `appKeyScripts`). */
  others: z.string().regex(/^[0-9a-f]{64}$/),
});

/**
 * Shell helpers of a second app's deploy-key step. `own_lines mine|others <file>` prints the
 * file's lines that are the app's, or every other line as it is: a line is the app's when it is no
 * comment and its key, the second word, is one of `$DROP`. `others_sum <file>` is the SHA-256 of
 * the other key lines as inspection reads them: trimmed, neither blank nor a comment, nor a
 * scheduled check's or a preview's key in OpsCrew's form (`$KEEP_RE`).
 */
const APP_KEY_HELPERS = `${KEY_FILTER}
keys_file() { printf '%s/.ssh/authorized_keys' "$(getent passwd "$USER_NAME" | cut -d: -f6)"; }
own_lines() {
  awk -v drop=" $DROP " -v want="$1" '{
    l = $0; sub(/^[ \\t\\r]+/, "", l); sub(/[ \\t\\r]+$/, "", l)
    n = split(l, w, /[ \\t]+/)
    own = (l !~ /^#/ && n >= 2 && index(drop, " " w[2] " ") > 0)
    if ((want == "mine") == own) print
  }' "$2"
}
others_sum() {
  sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$1" | grep -v -e '^$' -e '^#' | key_lines other - | own_lines others - | sha256sum | cut -d ' ' -f 1
}`;

/**
 * `deploy-key` of a second app on a server OpsCrew created (030), run as the login, the deploy
 * user: only the app's own lines change, the lines holding a key of `drop` (its key, a rotation's
 * old one and those its record names). `keys` (none in a teardown) follow every other line,
 * which stays as it is, in its order: the first app's deploy key, other apps' keys, the scheduled
 * checks' and the previews' keys, and any line OpsCrew did not write. `others` pins the SHA-256 of
 * the key lines inspection read besides the app's: under a lock the apps' deploy-key steps take
 * turns with, the apply writes nothing when they changed since, and the verify checks them again.
 */
function appKeyScripts(step: HostStep): StepScripts {
  const p = params(step, AppKeysParams);
  const keys = p.keys === "" ? [] : p.keys.split("\n");
  return scripts({
    name: "deploy-key.app",
    params: {
      USER_NAME: p.user,
      KEY_1: keys[0] ?? "",
      KEY_2: keys[1] ?? "",
      COUNT: keys.length,
      DROP: p.drop,
      OTHERS_SHA256: p.others,
      KEEP_RE,
    },
    helpers: APP_KEY_HELPERS,
    verify: `  k=$(keys_file)
  [ -f "$k" ] && [ ! -L "$k" ] || return 1
  [ "$(own_lines mine "$k" | wc -l | tr -d ' ')" = "$COUNT" ] || return 1
  for line in "$KEY_1" "$KEY_2"; do
    if [ -n "$line" ]; then grep -qxF -- "$line" "$k" || return 1; fi
  done
  [ "$(others_sum "$k")" = "$OTHERS_SHA256" ]`,
    apply: `h=$(getent passwd "$USER_NAME" | cut -d: -f6)
if [ -z "$h" ] || [ "$h" = / ]; then fail "The $USER_NAME user has no home directory."; fi
if [ -L "$h/.ssh" ]; then fail "$h/.ssh is a symbolic link; OpsCrew does not follow it."; fi
k="$h/.ssh/authorized_keys"
if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
[ -f "$k" ] || fail "$k is missing, so OpsCrew changed nothing: on a server OpsCrew created it holds the deploy key of the app whose server it is."
# The deploy-key steps of the apps on this server take turns: each reads and writes the file
# under this lock. The check key's, the previews' and a rotation's own writers don't take it yet.
exec 9>"$h/.ssh/.opscrew-keys.lock"
flock -w 120 9 || fail "Another change to the deploy user's keys did not finish within two minutes, so OpsCrew changed nothing."
# Every line that is not the app's stays as it is, in its order: read in this shell, so a failed
# read stops the step before any write, and written only while their key lines are the ones this
# plan was made with.
kept=$(own_lines others "$k") || fail "OpsCrew could not read $k, so it changed nothing."
if [ "$(printf '%s\\n' "$kept" | others_sum -)" != "$OTHERS_SHA256" ]; then
  fail "The deploy user's authorized_keys changed since this plan was made, so OpsCrew changed nothing. Make a fresh plan."
fi
{
  if [ -n "$kept" ]; then printf '%s\\n' "$kept"; fi
  for line in "$KEY_1" "$KEY_2"; do
    if [ -n "$line" ]; then printf '%s\\n' "$line"; fi
  done
} | write_file "$k" 0600${
      keys.length === 0
        ? `
# The login this step runs as ends with the app's key line, so its result is checked here.
[ "$(own_lines mine "$k" | wc -l | tr -d ' ')" = 0 ] && [ "$(others_sum "$k")" = "$OTHERS_SHA256" ] ||
  fail "The deploy user's authorized_keys still holds a key line of the app, or its other lines changed." 5`
        : ""
    }`,
    failed:
      "The deploy user's authorized_keys does not hold the app's planned key lines, or its other lines changed.",
    doing: keys.length === 0 ? "removing the app's deploy key" : "writing the app's deploy key",
    timeoutMs: 3 * MINUTE,
    ...(keys.length === 0 ? { verifiedInApply: true as const } : {}),
  });
}

function deployUserScripts(purpose: HostPlan["purpose"], step: HostStep): StepScripts {
  if (purpose === "undo") {
    return scripts({
      name: "deploy-user.undo",
      params: { USER_NAME: "deploy" },
      verify: `  ! getent passwd "$USER_NAME" >/dev/null 2>&1`,
      snapshot: `if getent passwd "$USER_NAME" >/dev/null 2>&1; then echo prev.existed=true; else echo prev.existed=false; fi`,
      apply: `if getent passwd "$USER_NAME" >/dev/null 2>&1; then
  pkill -u "$USER_NAME" >/dev/null 2>&1 || true
  sleep 1
  userdel -r "$USER_NAME" >/dev/null 2>&1 || userdel "$USER_NAME" >/dev/null 2>&1 || true
fi
if getent passwd "$USER_NAME" >/dev/null 2>&1; then fail "OpsCrew could not remove the $USER_NAME user; it may still be logged in."; fi
if getent group "$USER_NAME" >/dev/null 2>&1 && [ -z "$(getent group "$USER_NAME" | cut -d: -f4)" ]; then groupdel "$USER_NAME" >/dev/null 2>&1 || true; fi`,
      failed: "The deploy user still exists.",
      doing: "removing the deploy user",
      timeoutMs: 2 * MINUTE,
    });
  }
  const p = params(step, z.object({ user: z.literal("deploy") }));
  return scripts({
    name: "deploy-user",
    params: { USER_NAME: p.user },
    verify: `  getent passwd "$USER_NAME" >/dev/null 2>&1 || return 1
  id -nG "$USER_NAME" | tr ' ' '\\n' | grep -qx docker || return 1`,
    snapshot: `if getent passwd "$USER_NAME" >/dev/null 2>&1; then echo prev.existed=true; else echo prev.existed=false; fi
if id -nG "$USER_NAME" 2>/dev/null | tr ' ' '\\n' | grep -qx docker; then echo prev.dockerGroup=true; else echo prev.dockerGroup=false; fi`,
    apply: `getent group docker >/dev/null 2>&1 || fail 'The docker group is missing; Docker must be installed first.'
if ! getent passwd "$USER_NAME" >/dev/null 2>&1; then
  useradd --create-home --user-group --shell /bin/bash "$USER_NAME"
  # "*" means no password login at all, without marking the account locked for key logins.
  usermod -p '*' "$USER_NAME"
fi
usermod -aG docker "$USER_NAME"`,
    failed: "The deploy user does not have Docker access after the change.",
    doing: "creating the deploy user",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// sshd

const SshdParams = z.object({
  permitRootLogin: z.enum(["no", "prohibit-password"]),
  disablePasswords: z.boolean(),
  kbdInteractiveOff: z.boolean(),
  moduliFile: z.boolean(),
  ecdsaHostKey: z.enum(ECDSA_HOST_KEY_TYPES).optional(),
});

const SSHD_RELOAD =
  "systemctl try-reload-or-restart ssh.service 2>/dev/null || systemctl try-reload-or-restart sshd.service";

const SSHD_UNDO_TIMER = "! systemctl is-active --quiet opscrew-undo-sshd.timer";

/**
 * The first lines of every undo script the dead-man switch runs: it takes turns with a cancel
 * (whoever holds `<step>.lock` first decides), does nothing once cancelled, and marks itself as
 * fired before it changes anything (so a cancel racing it knows).
 */
function undoPreamble(step: GuardedStep, what: string): string {
  return `#!/bin/sh
# Written by OpsCrew: ${what}
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
# Takes turns with a cancel: whoever holds the lock first decides; a cancelled undo does nothing.
exec 9>${DEAD_MAN_DIR}/${step}.lock
flock 9
if [ -e ${DEAD_MAN_DIR}/${step}.cancelled ]; then exit 0; fi
touch ${DEAD_MAN_DIR}/${step}.fired`;
}

/**
 * Dead-man capture shared by sshd setup and undo: restore the drop-in and OpsCrew's moduli file
 * as they are right now, and bring a stopped or failed ssh unit back (reset-failed, then
 * reload-or-restart; Debian/Ubuntu call it ssh.service).
 */
const SSHD_CAPTURE = `if [ -f ${SSHD_DROP_IN} ]; then cp -p ${SSHD_DROP_IN} ${DEAD_MAN_DIR}/sshd.prev; else rm -f ${DEAD_MAN_DIR}/sshd.prev; fi
if [ -f ${SSHD_MODULI_FILE} ]; then cp -p ${SSHD_MODULI_FILE} ${DEAD_MAN_DIR}/moduli.prev; else rm -f ${DEAD_MAN_DIR}/moduli.prev; fi
cat > ${DEAD_MAN_DIR}/sshd.undo.sh <<'OPSCREW_UNDO'
${undoPreamble("sshd", "puts the previous SSH settings back.")}
if [ -f ${DEAD_MAN_DIR}/sshd.prev ]; then cp -p ${DEAD_MAN_DIR}/sshd.prev ${SSHD_DROP_IN}; else rm -f ${SSHD_DROP_IN}; fi
if [ -f ${DEAD_MAN_DIR}/moduli.prev ]; then cp -p ${DEAD_MAN_DIR}/moduli.prev ${SSHD_MODULI_FILE}; else rm -f ${SSHD_MODULI_FILE}; fi
systemctl reset-failed ssh.service sshd.service >/dev/null 2>&1 || true
systemctl reload-or-restart ssh.service >/dev/null 2>&1 || systemctl reload-or-restart sshd.service >/dev/null 2>&1 || true
OPSCREW_UNDO`;

function sshdScripts(purpose: HostPlan["purpose"], step: HostStep): StepScripts {
  if (purpose === "undo") {
    return scripts({
      name: "sshd.undo",
      params: {
        DROPIN: SSHD_DROP_IN,
        BACKUP: SSHD_BACKUP,
        HEADER: SSHD_HEADER,
        MODULI_FILE: SSHD_MODULI_FILE,
      },
      verify: `  if [ -f "$BACKUP" ]; then cmp -s "$BACKUP" "$DROPIN" || return 1
  elif [ -f "$DROPIN" ]; then return 1; fi
  [ ! -e "$MODULI_FILE" ] || return 1
  ${SSHD_UNDO_TIMER}`,
      snapshot: `if [ -f "$DROPIN" ]; then echo prev.dropIn=present; else echo prev.dropIn=absent; fi`,
      apply: `if [ -f "$BACKUP" ]; then cp -p "$BACKUP" "$DROPIN"; else rm -f "$DROPIN"; fi
[ -d /run/sshd ] || install -d -m 0755 /run/sshd
if ! sshd -t >/dev/null 2>&1; then
  sh ${DEAD_MAN_DIR}/sshd.undo.sh >/dev/null 2>&1 || true
  fail 'The previous SSH settings did not pass sshd -t, so OpsCrew kept its own.' 4
fi
rm -f "$MODULI_FILE"
${SSHD_RELOAD}`,
      failed: "The previous SSH settings are not back.",
      deadMan: { step: "sshd", capture: SSHD_CAPTURE, params: {} },
      doing: "restoring the previous SSH settings",
      timeoutMs: 2 * MINUTE,
    });
  }
  const p = params(step, SshdParams);
  const dropIn = sshdDropIn(p);
  return scripts({
    name: "sshd",
    params: {
      DROPIN: SSHD_DROP_IN,
      BACKUP: SSHD_BACKUP,
      HEADER: SSHD_HEADER,
      ROOT_LOGIN: p.permitRootLogin,
      PASSWORDS_OFF: p.disablePasswords,
      KBD_OFF: p.kbdInteractiveOff,
      DROPIN_B64: base64(dropIn),
      DROPIN_SHA256: sha256Hex(dropIn),
      MODULI: SSHD_MODULI,
      MODULI_FILE: SSHD_MODULI_FILE,
      MODULI_ON: p.moduliFile,
    },
    helpers: `config_ok() {
  eff=$(sshd -T 2>/dev/null) || return 1
  alt=$ROOT_LOGIN
  if [ "$ROOT_LOGIN" = prohibit-password ]; then alt=without-password; fi
  printf '%s\\n' "$eff" | grep -Eqx "permitrootlogin ($ROOT_LOGIN|$alt)" || return 1
  if [ "$PASSWORDS_OFF" = true ]; then printf '%s\\n' "$eff" | grep -qx 'passwordauthentication no' || return 1; fi
  if [ "$KBD_OFF" = true ]; then printf '%s\\n' "$eff" | grep -Eqx '(kbdinteractiveauthentication|challengeresponseauthentication) no' || return 1; fi
  return 0
}
dropin_ok() { [ -f "$DROPIN" ] && [ "$(sha256sum "$DROPIN" | cut -d ' ' -f 1)" = "$DROPIN_SHA256" ]; }
moduli_ok() {
  [ "$MODULI_ON" = true ] || return 0
  [ -f "$MODULI_FILE" ] && [ -z "$(awk '!(${MODULI_FILTER})' "$MODULI_FILE")" ]
}`,
    verify: `  config_ok || return 1
  dropin_ok || return 1
  moduli_ok || return 1
  ${SSHD_UNDO_TIMER}`,
    snapshot: `if [ -f "$DROPIN" ]; then echo prev.dropIn=present; else echo prev.dropIn=absent; fi
eff=$(sshd -T 2>/dev/null) || eff=''
echo "prev.permitRootLogin=$(printf '%s\\n' "$eff" | sed -n 's/^permitrootlogin //p' | head -n 1)"
echo "prev.passwordAuthentication=$(printf '%s\\n' "$eff" | sed -n 's/^passwordauthentication //p' | head -n 1)"`,
    apply: `install -d -m 0755 /etc/ssh/sshd_config.d
install -d -m 0700 ${OPSCREW_DIR} ${BACKUP_DIR}
# Keep the file that was there before OpsCrew, once, for undo.
if [ -f "$DROPIN" ] && [ ! -e "$BACKUP" ] && ! head -n 1 "$DROPIN" | grep -qxF -- "$HEADER"; then cp -p "$DROPIN" "$BACKUP"; fi
# The Diffie-Hellman groups of 3072 bits and more, in a copy that sshd reads through ModuliFile.
if [ "$MODULI_ON" = true ]; then
  moduli=$(awk '${MODULI_FILTER}' "$MODULI")
  printf '%s\\n' "$moduli" | write_file "$MODULI_FILE" 0644
fi
printf '%s' "$DROPIN_B64" | base64 -d | write_file "$DROPIN" 0644
[ -d /run/sshd ] || install -d -m 0755 /run/sshd
if ! sshd -t >/dev/null 2>&1; then
  sh ${DEAD_MAN_DIR}/sshd.undo.sh >/dev/null 2>&1 || true
  fail 'The new SSH settings did not pass sshd -t, so OpsCrew put the previous ones back.' 4
fi
if ! config_ok; then
  sh ${DEAD_MAN_DIR}/sshd.undo.sh >/dev/null 2>&1 || true
  fail 'Another SSH setting takes precedence over the file OpsCrew writes (a file in /etc/ssh/sshd_config.d that is read first, or a Match block), so OpsCrew put the previous settings back.' 4
fi
${SSHD_RELOAD}`,
    failed: "The SSH settings are not in effect.",
    deadMan: { step: "sshd", capture: SSHD_CAPTURE, params: {} },
    doing: "changing the SSH settings",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// ufw

const PortsOrEmptySchema = z.string().regex(/^(\d{1,5}( \d{1,5})*)?$/);
const PolicySchema = z.enum(["", "allow", "deny", "reject"]);

const UfwParams = z.object({
  /** Every port SSH answers on (for the plan's text). */
  sshPorts: PortsSchema,
  /** SSH ports no existing allow/limit rule covers yet: OpsCrew adds a rule for each. */
  sshRulePorts: PortsOrEmptySchema,
  /** Web rules (`80/tcp 443/tcp 443/udp`) no existing open rule covers yet. */
  webRules: RulesSchema,
  web: z.boolean(),
  enable: z.boolean(),
  install: z.boolean(),
  /** ufw is on with default incoming "allow": set it to deny (after the SSH rule). */
  denyIncoming: z.literal(true).optional(),
  /** Plan-declared public ports (`<port>/<tcp|udp>`) no existing open rule covers yet. */
  publicPortAdd: RulesSchema.optional(),
  /** Previously added `opscrew-public-port` rules no longer in the plan. */
  publicPortRemove: RulesSchema.optional(),
});

const UfwUndoParams = z.object({
  removeRules: RulesSchema,
  disable: z.boolean(),
  removePackage: z.boolean(),
  defaultIncoming: PolicySchema,
  defaultOutgoing: PolicySchema,
  defaultRouted: PolicySchema,
});

/**
 * A teardown's `ufw` step: the app's `opscrew-public-port` rules no other app lists (Q7, 094), and
 * OpsCrew's web rules once the last website goes (108).
 */
const UfwTeardownParams = z.strictObject({
  publicPortRemove: RulesSchema.optional(),
  webRemove: RulesSchema.optional(),
});

const UFW_HELPERS = `ufw_active() { ufw status 2>/dev/null | grep -q '^Status: active'; }
ufw_added() { ufw show added 2>/dev/null || true; }
has_rule() { printf '%s\\n' "$ADDED" | grep -Eq "^ufw allow $1( comment .*)?\\$"; }
has_own_rule() { printf '%s\\n' "$ADDED" | grep -qxF "ufw allow $1 comment '$2'"; }
# The default policy ufw keeps in /etc/default/ufw, as a ufw word (allow, deny, reject).
ufw_policy() {
  sed -n "s/^DEFAULT_$1_POLICY=\\"\\{0,1\\}\\([A-Z]*\\)\\"\\{0,1\\}\\$/\\1/p" /etc/default/ufw 2>/dev/null | head -n 1 |
    sed -e 's/^ACCEPT$/allow/' -e 's/^DROP$/deny/' -e 's/^REJECT$/reject/'
}
# Lines for an undo script that put today's default policies back.
policy_lines() {
  for pair in INPUT:incoming OUTPUT:outgoing FORWARD:routed; do
    policy=$(ufw_policy "\${pair%%:*}")
    case "$policy" in allow|deny|reject) echo "ufw default $policy \${pair#*:} >/dev/null 2>&1 || true" ;; esac
  done
}`;

const UFW_UNDO_TIMER = "! systemctl is-active --quiet opscrew-undo-ufw.timer";

function ufwScripts(purpose: HostPlan["purpose"], step: HostStep): StepScripts {
  if (purpose === "undo") {
    const p = params(step, UfwUndoParams);
    const sp = {
      REMOVE_RULES: p.removeRules,
      DISABLE: p.disable,
      REMOVE_PACKAGE: p.removePackage,
      DEFAULT_INCOMING: p.defaultIncoming,
      DEFAULT_OUTGOING: p.defaultOutgoing,
      DEFAULT_ROUTED: p.defaultRouted,
    };
    const capture = `ADDED=$(ufw_added)
was_active=no
if ufw_active; then was_active=yes; fi
{
  cat <<'OPSCREW_UNDO'
${undoPreamble("ufw", "puts back the firewall rules OpsCrew was removing.")}
OPSCREW_UNDO
  policy_lines
  for r in $REMOVE_RULES; do if has_rule "$r"; then echo "ufw allow $r >/dev/null 2>&1 || true"; fi; done
  if [ "$was_active" = yes ]; then echo 'ufw --force enable >/dev/null 2>&1 || true'; fi
} > ${DEAD_MAN_DIR}/ufw.undo.sh`;
    return scripts({
      name: "ufw.undo",
      params: sp,
      helpers: UFW_HELPERS,
      verify: `  if ! command -v ufw >/dev/null 2>&1; then return 0; fi
  ADDED=$(ufw_added)
  for r in $REMOVE_RULES; do if has_rule "$r"; then return 1; fi; done
  if [ "$DISABLE" = true ] && ufw_active; then return 1; fi
  if [ -n "$DEFAULT_INCOMING" ] && [ "$(ufw_policy INPUT)" != "$DEFAULT_INCOMING" ]; then return 1; fi
  if [ -n "$DEFAULT_OUTGOING" ] && [ "$(ufw_policy OUTPUT)" != "$DEFAULT_OUTGOING" ]; then return 1; fi
  if [ -n "$DEFAULT_ROUTED" ] && [ "$(ufw_policy FORWARD)" != "$DEFAULT_ROUTED" ]; then return 1; fi
  ${UFW_UNDO_TIMER}`,
      snapshot: "if ufw_active; then echo prev.active=true; else echo prev.active=false; fi",
      apply: `command -v ufw >/dev/null 2>&1 || exit 0
# The default policies OpsCrew set go back to what they were first, so a default of "allow" is
# back before OpsCrew's SSH rule goes (SSH is never closed in between); ufw goes off last.
if [ -n "$DEFAULT_INCOMING" ]; then ufw default "$DEFAULT_INCOMING" incoming >/dev/null; fi
if [ -n "$DEFAULT_OUTGOING" ]; then ufw default "$DEFAULT_OUTGOING" outgoing >/dev/null; fi
if [ -n "$DEFAULT_ROUTED" ]; then ufw default "$DEFAULT_ROUTED" routed >/dev/null; fi
for r in $REMOVE_RULES; do ufw --force delete allow "$r" >/dev/null 2>&1 || true; done
if [ "$DISABLE" = true ]; then ufw --force disable >/dev/null; fi`,
      failed: "OpsCrew's firewall rules are still there.",
      postApply: p.removePackage
        ? applyScript(
            "ufw.undo-package",
            {},
            "",
            "if is_installed ufw; then apt_get remove ufw; fi",
          )
        : undefined,
      deadMan: { step: "ufw", capture, params: sp },
      doing: "removing OpsCrew's firewall rules",
      timeoutMs: 5 * MINUTE,
    });
  }
  if (purpose === "teardown") {
    // Closes ports only, never SSH (neither a public port nor a web port is SSH's), so no dead-man
    // switch.
    const p = params(step, UfwTeardownParams);
    return scripts({
      name: "ufw.teardown",
      params: {
        PUBLIC_REMOVE: p.publicPortRemove ?? "",
        PUBLIC_COMMENT: UFW_PUBLIC_PORT_COMMENT,
        WEB_REMOVE: p.webRemove ?? "",
        WEB_COMMENT: UFW_WEB_COMMENT,
      },
      helpers: UFW_HELPERS,
      verify: `  command -v ufw >/dev/null 2>&1 || return 0
  ADDED=$(ufw_added)
  for r in $PUBLIC_REMOVE; do if has_own_rule "$r" "$PUBLIC_COMMENT"; then return 1; fi; done
  for r in $WEB_REMOVE; do if has_own_rule "$r" "$WEB_COMMENT"; then return 1; fi; done`,
      apply: `command -v ufw >/dev/null 2>&1 || exit 0
ADDED=$(ufw_added)
for r in $PUBLIC_REMOVE; do
  if has_own_rule "$r" "$PUBLIC_COMMENT"; then ufw --force delete allow "$r" >/dev/null; fi
done
for r in $WEB_REMOVE; do
  if has_own_rule "$r" "$WEB_COMMENT"; then ufw --force delete allow "$r" >/dev/null; fi
done`,
      failed: "The app's ports are still open in ufw.",
      doing: "closing the app's ports in ufw",
      timeoutMs: MINUTE,
    });
  }
  const p = params(step, UfwParams);
  const sp = {
    SSH_PORTS: p.sshRulePorts,
    WEB_ADD: p.webRules,
    WEB: p.web,
    ENABLE: p.enable,
    DENY_INCOMING: p.denyIncoming === true,
    WEB_RULES: WEB_RULES.join(" "),
    SSH_COMMENT: UFW_SSH_COMMENT,
    WEB_COMMENT: UFW_WEB_COMMENT,
    PUBLIC_ADD: p.publicPortAdd ?? "",
    PUBLIC_REMOVE: p.publicPortRemove ?? "",
    PUBLIC_COMMENT: UFW_PUBLIC_PORT_COMMENT,
  };
  // The undo the dead-man runs: delete the rules this change adds, put the default policies back
  // and turn ufw off if it was off.
  const capture = `ADDED=$(ufw_added)
was_active=no
if ufw_active; then was_active=yes; fi
{
  cat <<'OPSCREW_UNDO'
${undoPreamble("ufw", "puts the previous firewall state back.")}
OPSCREW_UNDO
  if [ "$was_active" = no ]; then echo 'ufw --force disable >/dev/null 2>&1 || true'; fi
  policy_lines
  for port in $SSH_PORTS; do if ! has_rule "$port/tcp"; then echo "ufw --force delete allow $port/tcp >/dev/null 2>&1 || true"; fi; done
  for r in $WEB_ADD; do if ! has_rule "$r"; then echo "ufw --force delete allow $r >/dev/null 2>&1 || true"; fi; done
  for r in $PUBLIC_ADD; do if ! has_rule "$r"; then echo "ufw --force delete allow $r >/dev/null 2>&1 || true"; fi; done
  for r in $PUBLIC_REMOVE; do if has_own_rule "$r" "$PUBLIC_COMMENT"; then echo "ufw allow $r comment '$PUBLIC_COMMENT' >/dev/null 2>&1 || true"; fi; done
  if [ "$WEB" != true ]; then
    for r in $WEB_RULES; do if has_own_rule "$r" "$WEB_COMMENT"; then echo "ufw allow $r comment '$WEB_COMMENT' >/dev/null 2>&1 || true"; fi; done
  fi
} > ${DEAD_MAN_DIR}/ufw.undo.sh`;
  return scripts({
    name: "ufw",
    params: sp,
    helpers: UFW_HELPERS,
    // SSH_PORTS, WEB_ADD and PUBLIC_ADD hold only what no existing rule covers (the plan worked
    // that out from the rules on the server, including source-limited and "limit" rules).
    verify: `  command -v ufw >/dev/null 2>&1 || return 1
  ufw_active || return 1
  ADDED=$(ufw_added)
  for port in $SSH_PORTS; do has_rule "$port/tcp" || return 1; done
  for r in $WEB_ADD; do has_rule "$r" || return 1; done
  for r in $PUBLIC_ADD; do has_rule "$r" || return 1; done
  for r in $PUBLIC_REMOVE; do if has_own_rule "$r" "$PUBLIC_COMMENT"; then return 1; fi; done
  if [ "$WEB" != true ]; then
    for r in $WEB_RULES; do if has_own_rule "$r" "$WEB_COMMENT"; then return 1; fi; done
  fi
  if [ "$DENY_INCOMING" = true ]; then
    case "$(ufw_policy INPUT)" in deny|reject) ;; *) return 1 ;; esac
  fi
  ${UFW_UNDO_TIMER}`,
    snapshot: `if command -v ufw >/dev/null 2>&1; then echo prev.installed=true; else echo prev.installed=false; fi
if ufw_active; then echo prev.active=true; else echo prev.active=false; fi
echo "prev.rules=$(ufw_added | sed -n -e "s/^ufw //" -e "s/ comment '.*'\\$//" -e '/^[a-z]/p' | tr '\\n' ',' | sed 's/,$//')"
echo "prev.defaultIncoming=$(ufw_policy INPUT)"
echo "prev.defaultOutgoing=$(ufw_policy OUTPUT)"
echo "prev.defaultRouted=$(ufw_policy FORWARD)"`,
    preApply: p.install
      ? applyScript(
          "ufw.install",
          {},
          "",
          "if ! command -v ufw >/dev/null 2>&1; then apt_get update; apt_get install ufw; fi",
        )
      : undefined,
    apply: `command -v ufw >/dev/null 2>&1 || fail 'ufw is not installed.'
ADDED=$(ufw_added)
# The SSH rule for every port sshd listens on comes first, before anything else changes.
for port in $SSH_PORTS; do
  if ! has_rule "$port/tcp"; then ufw allow "$port/tcp" comment "$SSH_COMMENT" >/dev/null; fi
done
for r in $WEB_ADD; do
  if ! has_rule "$r"; then ufw allow "$r" comment "$WEB_COMMENT" >/dev/null; fi
done
for r in $PUBLIC_ADD; do
  if ! has_rule "$r"; then ufw allow "$r" comment "$PUBLIC_COMMENT" >/dev/null; fi
done
for r in $PUBLIC_REMOVE; do
  if has_own_rule "$r" "$PUBLIC_COMMENT"; then ufw --force delete allow "$r" >/dev/null; fi
done
if [ "$WEB" != true ]; then
  # No app needs them: remove web rules OpsCrew added earlier, never the server's own.
  for r in $WEB_RULES; do
    if has_own_rule "$r" "$WEB_COMMENT"; then ufw --force delete allow "$r" >/dev/null; fi
  done
fi
# ufw was on but let everything in: deny incoming by default, now that the SSH rule is there.
if [ "$DENY_INCOMING" = true ]; then
  case "$(ufw_policy INPUT)" in deny|reject) ;; *) ufw default deny incoming >/dev/null ;; esac
fi
if [ "$ENABLE" = true ] && ! ufw_active; then
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw --force enable >/dev/null
fi
ufw_active || fail 'ufw did not turn on.'`,
    failed: "The firewall rules are not in effect.",
    deadMan: { step: "ufw", capture, params: sp },
    doing: "setting up the ufw firewall",
    timeoutMs: 5 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// ssh-firewall: a runner machine's SSH ports only from the sources the user named (ssh-firewall.ts)

/** An address or network as {@link canonicalSshSource} gives it. */
const SshSourceSchema = z.string().refine((text) => canonicalSshSource(text) === text);

const SshFirewallParams = z.union([
  z.strictObject({ remove: z.literal(true) }),
  z.strictObject({
    /** The sources, space-separated, as {@link sshSources} gives them. */
    sources: z.string().refine((text) => {
      const list = text.split(" ");
      return (
        list.every((item) => SshSourceSchema.safeParse(item).success) &&
        sshSources(list).join(" ") === text
      );
    }),
    /** The ports sshd listens on, space-separated, ascending. */
    ports: z
      .string()
      .regex(/^\d{1,5}( \d{1,5})*$/)
      .refine((text) =>
        text
          .split(" ")
          .map(Number)
          .every(
            (port, i, list) => port > 0 && port < 65536 && (i === 0 || port > (list[i - 1] ?? 0)),
          ),
      ),
    /** The address OpsCrew connected from when the plan was made, one of the sources'. */
    from: SshSourceSchema.refine((text) => !text.includes("/")),
    /** A home server without nft: nftables is installed before the table is loaded. */
    install: z.literal("nftables").optional(),
  }),
]);

/** `file_is <path> <sha256>`: the file exists and has that SHA-256. */
const FILE_IS = `file_is() { [ -f "$1" ] && [ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$2" ]; }`;

const SSH_FIREWALL_HELPERS = `${SSH_FIREWALL_FUNCTIONS}
${FILE_IS}`;

const SSH_FIREWALL_UNDO_TIMER = "! systemctl is-active --quiet opscrew-undo-ssh-firewall.timer";

/**
 * Dead-man capture of the SSH firewall: the undo puts OpsCrew's rules from before back (when it
 * was on with other sources or ports), or removes its table, unit and rules file.
 */
const SSH_FIREWALL_CAPTURE = `if [ -f ${SSH_FIREWALL_RULES} ]; then cp -p ${SSH_FIREWALL_RULES} ${DEAD_MAN_DIR}/ssh-firewall.prev; else rm -f ${DEAD_MAN_DIR}/ssh-firewall.prev; fi
cat > ${DEAD_MAN_DIR}/ssh-firewall.undo.sh <<'OPSCREW_UNDO'
${undoPreamble("ssh-firewall", "puts the previous SSH firewall back, or removes OpsCrew's table.")}
if [ -f ${DEAD_MAN_DIR}/ssh-firewall.prev ]; then
  cp -p ${DEAD_MAN_DIR}/ssh-firewall.prev ${SSH_FIREWALL_RULES}
  nft -f ${SSH_FIREWALL_RULES} || true
else
  systemctl disable --quiet ${SSH_FIREWALL_SERVICE} >/dev/null 2>&1 || true
  rm -f ${SSH_FIREWALL_UNIT} ${SSH_FIREWALL_RULES}
  systemctl daemon-reload >/dev/null 2>&1 || true
  if nft list table ${SSH_FIREWALL_TABLE} >/dev/null 2>&1; then nft delete table ${SSH_FIREWALL_TABLE} || true; fi
fi
OPSCREW_UNDO`;

function sshFirewallScripts(step: HostStep): StepScripts {
  const p = params(step, SshFirewallParams);
  const files = {
    RULES: SSH_FIREWALL_RULES,
    UNIT: SSH_FIREWALL_UNIT,
    SERVICE: SSH_FIREWALL_SERVICE,
  };
  const snapshot = `if [ -n "$(nft_table)" ]; then echo prev.table=present; else echo prev.table=absent; fi`;
  if ("remove" in p) {
    return scripts({
      name: "ssh-firewall.remove",
      params: files,
      helpers: SSH_FIREWALL_HELPERS,
      verify: `  [ -z "$(nft_table)" ] || return 1
  [ ! -e "$UNIT" ] && [ ! -e "$RULES" ]`,
      snapshot,
      apply: `if [ -e "$UNIT" ]; then
  systemctl disable --quiet "$SERVICE" || true
  rm -f "$UNIT"
  systemctl daemon-reload
fi
rm -f "$RULES"
# Only OpsCrew's own table goes; every other table and rule stays.
if [ -n "$(nft_table)" ]; then nft delete table ${SSH_FIREWALL_TABLE}; fi`,
      failed: "OpsCrew's SSH firewall is still there.",
      doing: "removing OpsCrew's SSH firewall",
      timeoutMs: 2 * MINUTE,
    });
  }
  const firewall = { sources: p.sources.split(" "), ports: p.ports.split(" ").map(Number) };
  const rules = sshFirewallRules(firewall);
  return scripts({
    name: "ssh-firewall",
    params: {
      ...files,
      RULES_B64: base64(rules),
      RULES_SHA256: sha256Hex(rules),
      UNIT_B64: base64(SSH_FIREWALL_UNIT_TEXT),
      UNIT_SHA256: sha256Hex(SSH_FIREWALL_UNIT_TEXT),
      LISTING: sshFirewallListing(firewall),
      FROM: p.from,
    },
    helpers: SSH_FIREWALL_HELPERS,
    verify: `  command -v nft >/dev/null 2>&1 || return 1
  file_is "$RULES" "$RULES_SHA256" || return 1
  file_is "$UNIT" "$UNIT_SHA256" || return 1
  [ "$(systemctl is-enabled "$SERVICE" 2>/dev/null)" = enabled ] || return 1
  [ "$(nft_table)" = "$LISTING" ] || return 1
  ${SSH_FIREWALL_UNDO_TIMER}`,
    snapshot,
    apply: `command -v nft >/dev/null 2>&1 || fail 'The nft command (from the nftables package) is not installed.'
# Never lock OpsCrew out: the connection this runs over comes from the address the plan let in.
client=$(ssh_connection)
client=\${client%% *}
if [ "$client" != "$FROM" ]; then
  fail "OpsCrew now connects from \${client:-an address it could not read}, not from $FROM as when the plan was made, so it did not turn the SSH firewall on." 4
fi
install -d -m 0700 ${OPSCREW_DIR}
install -d -m 0755 "$(dirname "$UNIT")"
printf '%s' "$RULES_B64" | base64 -d | write_file "$RULES" 0600
printf '%s' "$UNIT_B64" | base64 -d | write_file "$UNIT" 0644
systemctl daemon-reload
systemctl enable --quiet "$SERVICE"
# The unit loads the rules now and at boot, in one nft transaction that replaces OpsCrew's table.
systemctl restart "$SERVICE"`,
    failed: "OpsCrew's SSH firewall is not in effect.",
    ...(p.install === undefined
      ? {}
      : { preApply: applyScript("ssh-firewall.install", {}, "", NFT_INSTALL) }),
    deadMan: { step: "ssh-firewall", capture: SSH_FIREWALL_CAPTURE, params: {} },
    doing: "turning on OpsCrew's SSH firewall",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// server-firewall: in-place update of a server's own nftables firewall (see server-firewall.ts)

const SERVER_FIREWALL_HELPERS = `${SERVER_FIREWALL_FUNCTIONS}
${FILE_IS}`;

const SERVER_FIREWALL_UNDO_TIMER =
  "! systemctl is-active --quiet opscrew-undo-server-firewall.timer";

/**
 * Dead-man capture of the server's own firewall: saves both `/etc/opscrew/firewall.nft` and
 * `/etc/opscrew/firewall-networks.json`, and writes the undo script that restores both files (or
 * removes `/etc/opscrew/firewall-networks.json` if it did not exist yet) and reloads
 * `opscrew-firewall.service`.
 */
const SERVER_FIREWALL_CAPTURE = `if [ -f ${SERVER_FIREWALL_RULES} ]; then cp -p ${SERVER_FIREWALL_RULES} ${DEAD_MAN_DIR}/server-firewall.prev; else rm -f ${DEAD_MAN_DIR}/server-firewall.prev; fi
if [ -f ${SERVER_FIREWALL_NETWORKS_FILE} ]; then cp -p ${SERVER_FIREWALL_NETWORKS_FILE} ${DEAD_MAN_DIR}/server-firewall.networks.prev; else rm -f ${DEAD_MAN_DIR}/server-firewall.networks.prev; fi
cat > ${DEAD_MAN_DIR}/server-firewall.undo.sh <<'OPSCREW_UNDO'
${undoPreamble("server-firewall", "puts the previous server firewall and its networks record back.")}
if [ -f ${DEAD_MAN_DIR}/server-firewall.prev ]; then
  cp -p ${DEAD_MAN_DIR}/server-firewall.prev ${SERVER_FIREWALL_RULES}
  systemctl restart ${SERVER_FIREWALL_SERVICE} >/dev/null 2>&1 || nft -f ${SERVER_FIREWALL_RULES} >/dev/null 2>&1 || true
fi
if [ -f ${DEAD_MAN_DIR}/server-firewall.networks.prev ]; then
  cp -p ${DEAD_MAN_DIR}/server-firewall.networks.prev ${SERVER_FIREWALL_NETWORKS_FILE}
else
  rm -f ${SERVER_FIREWALL_NETWORKS_FILE}
fi
OPSCREW_UNDO`;

function serverFirewallScripts(step: HostStep): StepScripts {
  const p = params(step, ServerFirewallFieldsSchema);
  const rules = serverFirewallRulesFile(p);
  const networks = serverFirewallNetworksJson(p);
  return scripts({
    name: "server-firewall",
    params: {
      RULES: SERVER_FIREWALL_RULES,
      NETWORKS_FILE: SERVER_FIREWALL_NETWORKS_FILE,
      SERVICE: SERVER_FIREWALL_SERVICE,
      RULES_B64: base64(rules),
      RULES_SHA256: sha256Hex(rules),
      NETWORKS_B64: base64(networks),
      NETWORKS_SHA256: sha256Hex(networks),
      LISTING: serverFirewallListing(p),
    },
    helpers: SERVER_FIREWALL_HELPERS,
    verify: `  command -v nft >/dev/null 2>&1 || return 1
  file_is "$RULES" "$RULES_SHA256" || return 1
  file_is "$NETWORKS_FILE" "$NETWORKS_SHA256" || return 1
  [ "$(nft_server_table)" = "$LISTING" ] || return 1
  ${SERVER_FIREWALL_UNDO_TIMER}`,
    snapshot: `if [ -f "$RULES" ]; then echo prev.rules=present; else echo prev.rules=absent; fi
if [ -f "$NETWORKS_FILE" ]; then echo prev.networks=present; else echo prev.networks=absent; fi`,
    apply: `command -v nft >/dev/null 2>&1 || fail 'The nft command (from the nftables package) is not installed.'
systemctl cat "$SERVICE" >/dev/null 2>&1 || fail "$SERVICE is not installed on this server."
install -d -m 0700 ${OPSCREW_DIR}
printf '%s' "$RULES_B64" | base64 -d | write_file "$RULES" 0600
# Reloads only table inet opscrew-firewall in one transaction; Docker and ufw tables stay intact.
systemctl restart "$SERVICE"
printf '%s' "$NETWORKS_B64" | base64 -d | write_file "$NETWORKS_FILE" 0600`,
    failed: "The server's own firewall is not in effect as planned.",
    deadMan: { step: "server-firewall", capture: SERVER_FIREWALL_CAPTURE, params: {} },
    doing: "updating the server's own firewall",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// private-interface: a provider's private network inside a running server (see
// private-interface.ts)

/**
 * Dead-man capture of the private interface: the undo puts OpsCrew's file from before back, or
 * takes it away with the interface's address, and applies netplan's settings as they were.
 */
const PRIVATE_INTERFACE_CAPTURE = `if [ -f ${PRIVATE_INTERFACE_FILE} ]; then cp -p ${PRIVATE_INTERFACE_FILE} ${DEAD_MAN_DIR}/private-interface.prev; else rm -f ${DEAD_MAN_DIR}/private-interface.prev; fi
printf 'ADDRESS=%s\n' "$ADDRESS" > ${DEAD_MAN_DIR}/private-interface.env
cat > ${DEAD_MAN_DIR}/private-interface.undo.sh <<'OPSCREW_UNDO'
${undoPreamble("private-interface", "puts the previous network settings back.")}
. ${DEAD_MAN_DIR}/private-interface.env
if [ -f ${DEAD_MAN_DIR}/private-interface.prev ]; then
  cp -p ${DEAD_MAN_DIR}/private-interface.prev ${PRIVATE_INTERFACE_FILE}
else
  rm -f ${PRIVATE_INTERFACE_FILE}
  iface=$(ip -4 -o addr show 2>/dev/null | grep -F " $ADDRESS " | awk '{ print $2; exit }')
  [ -z "$iface" ] || ip -4 addr del "$ADDRESS" dev "$iface" >/dev/null 2>&1 || true
fi
netplan generate >/dev/null 2>&1 || true
netplan apply >/dev/null 2>&1 || true
OPSCREW_UNDO`;

function privateInterfaceScripts(step: HostStep): StepScripts {
  const p = params(step, PrivateInterfaceParamsSchema);
  const file = privateInterfaceFile(p);
  const values = { MAC: p.mac, ADDRESS: p.address };
  return scripts({
    name: "private-interface",
    params: {
      ...values,
      FILE: PRIVATE_INTERFACE_FILE,
      FILE_B64: base64(file),
      FILE_SHA256: sha256Hex(file),
    },
    helpers: `${PRIVATE_INTERFACE_FUNCTIONS}
${FILE_IS}`,
    // Without OpsCrew's file the server's own first boot set the address up, which is as good.
    verify: `  iface=$(interface_of_mac) || return 1
  has_address "$iface" || return 1
  if has_default_route "$iface"; then return 1; fi
  [ ! -e "$FILE" ] || file_is "$FILE" "$FILE_SHA256" || return 1
  ! systemctl is-active --quiet opscrew-undo-private-interface.timer`,
    snapshot: `if [ -f "$FILE" ]; then echo prev.file=present; else echo prev.file=absent; fi`,
    apply: `command -v netplan >/dev/null 2>&1 || fail 'This server does not set its network up with netplan, so OpsCrew did not change it. Use a server with Ubuntu, which does, or set scaling.loadBalancer.kind to edge in opscrew/plan.yaml, then run opscrew provision again.'
systemctl is-active --quiet systemd-networkd || fail 'systemd-networkd does not run on this server, so OpsCrew did not change its network. Start it there as root (systemctl enable --now systemd-networkd), then run opscrew provision again.'
tries=0
until iface=$(interface_of_mac); do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || fail "The private network's interface ($MAC) did not show up on this server."
  sleep 1
done
# Never the interface this server is reached over.
if has_default_route "$iface"; then
  fail "The interface $iface ($MAC) carries this server's default route, so OpsCrew did not change it."
fi
printf '%s' "$FILE_B64" | base64 -d | write_file "$FILE" 0600
netplan generate || fail 'netplan refused the settings of the private network.'
# Only what changed is set up again: the public interface stays as it is.
networkctl reload
networkctl reconfigure "$iface" >/dev/null 2>&1 || true
tries=0
until has_address "$iface"; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || fail "The private network's interface $iface did not get the address $ADDRESS."
  sleep 1
done`,
    failed: "The private network's interface does not have its address.",
    deadMan: { step: "private-interface", capture: PRIVATE_INTERFACE_CAPTURE, params: values },
    doing: "setting up the private network's interface",
    // Under the automatic undo's two minutes, with time left to prove a new login.
    timeoutMs: 1.5 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// web-filter: only Cloudflare reaches the web ports Docker publishes (see web-filter.ts)

/** Space-separated IPv4 networks as {@link canonicalIpv4Cidr} gives them, sorted, without duplicates. */
const Ipv4NetworksSchema = z
  .string()
  .regex(/^[0-9./]{7,18}( [0-9./]{7,18})*$/)
  .refine(
    (value) => {
      const list = value.split(" ");
      return (
        list.every((net) => canonicalIpv4Cidr(net) === net) &&
        sortedNetworks(list).join(" ") === value
      );
    },
    { message: "must be sorted IPv4 networks without duplicates" },
  );

/** Space-separated IPv6 networks as {@link sortedIpv6Networks} gives them. */
const Ipv6NetworksSchema = z
  .string()
  .regex(/^[0-9a-f:/]{2,43}( [0-9a-f:/]{2,43})*$/)
  .refine(
    (value) => {
      const list = value.split(" ");
      return (
        list.every((net) => net.includes(":") && canonicalSshSource(net) === net) &&
        sortedIpv6Networks(list).join(" ") === value
      );
    },
    { message: "must be sorted IPv6 networks without duplicates" },
  );

const WebFilterParams = z.union([
  z.strictObject({ remove: z.literal(true) }),
  z.strictObject({
    ipv4: Ipv4NetworksSchema,
    ipv6: Ipv6NetworksSchema,
    /** No nft on the server: nftables is installed before the table is loaded. */
    install: z.literal("nftables").optional(),
  }),
  z.strictObject({
    ipv4: Ipv4NetworksSchema,
    /** The site is no longer published on IPv6: the IPv6 table goes. */
    removeIpv6: z.literal(true).optional(),
  }),
]);

/** Lines that remove OpsCrew's IPv6 table when it is there (`nft` may be missing then). */
const REMOVE_TABLE6 = `if command -v nft >/dev/null 2>&1 && nft list table ${WEB_FILTER_TABLE} >/dev/null 2>&1; then
  nft delete table ${WEB_FILTER_TABLE}
fi`;

/** Verify lines: OpsCrew's IPv6 table is not there. */
const NO_TABLE6 = `  if command -v nft >/dev/null 2>&1 && nft list table ${WEB_FILTER_TABLE} >/dev/null 2>&1; then
    return 1
  fi`;

/** Lines that remove the unit's nftables drop-in, and its folder when empty. */
const REMOVE_NFT_DROP_IN = `rm -f "$NFT_DROP_IN"
rmdir "$(dirname "$NFT_DROP_IN")" 2>/dev/null || true`;

/** Apply lines in both modes: the unit's drop-in, so it follows nftables.service (see web-filter.ts). */
const NFT_DROP_IN_WRITE = `# nftables.service flushes every table when it stops, restarts or reloads: the unit follows it.
install -d -m 0755 "$(dirname "$NFT_DROP_IN")"
printf '%s' "$NFTDROPIN_B64" | base64 -d | write_file "$NFT_DROP_IN" 0644
`;

/** Apply lines of the IPv4 filter on a server left with the IPv6 one: the table goes. */
const IPV6_REMOVAL = `# The site is no longer published on IPv6: OpsCrew's IPv6 table goes.
${REMOVE_TABLE6}
`;

/** Pre-apply on a server without nft (web filter with IPv6, SSH firewall): nftables goes in first. */
const NFT_INSTALL = `if ! command -v nft >/dev/null 2>&1; then
  apt_get update || fail 'apt-get update failed before OpsCrew changed anything; see ${APT_LOG} on the server.'
  apt_get install --no-install-recommends nftables || fail 'Installing nftables failed; see ${APT_LOG} on the server.'
fi`;

const WEB_FILTER_HELPERS = `${WEB_FILTER_FUNCTIONS}
${FILE_IS}
# Removes OpsCrew's jumps from DOCKER-USER and its chain.
remove_rules() {
  command -v iptables >/dev/null 2>&1 || return 0
  for spec in 'tcp 80' 'tcp 443' 'udp 443'; do
    proto=\${spec% *}
    port=\${spec#* }
    while iptables -w -C DOCKER-USER -p "$proto" -m conntrack --ctstate DNAT --ctorigdstport "$port" --ctdir ORIGINAL -j "$CHAIN" 2>/dev/null; do
      iptables -w -D DOCKER-USER -p "$proto" -m conntrack --ctstate DNAT --ctorigdstport "$port" --ctdir ORIGINAL -j "$CHAIN"
    done
  done
  if iptables -w -n -L "$CHAIN" >/dev/null 2>&1; then
    iptables -w -F "$CHAIN"
    iptables -w -X "$CHAIN" || fail "Another rule still jumps to OpsCrew's chain $CHAIN; remove that rule, then run the command again."
  fi
}`;

function webFilterScripts(step: HostStep): StepScripts {
  const p = params(step, WebFilterParams);
  const files = {
    SCRIPT: WEB_FILTER_SCRIPT,
    UNIT_FILE: WEB_FILTER_UNIT,
    DROP_IN: WEB_FILTER_DROP_IN,
    SERVICE: WEB_FILTER_SERVICE,
    CHAIN: WEB_FILTER_CHAIN,
  };
  if ("remove" in p) {
    return scripts({
      name: "web-filter.remove",
      params: { ...files, NFT_DROP_IN: WEB_FILTER_NFT_DROP_IN },
      helpers: WEB_FILTER_HELPERS,
      verify: `  [ ! -e "$SCRIPT" ] && [ ! -e "$UNIT_FILE" ] && [ ! -e "$DROP_IN" ] && [ ! -e "$NFT_DROP_IN" ] || return 1
  if command -v iptables >/dev/null 2>&1 && iptables -w -n -L "$CHAIN" >/dev/null 2>&1; then
    return 1
  fi
${NO_TABLE6}`,
      // Docker first stops requiring the filter (it keeps running), then the rules and files go.
      apply: `rm -f "$DROP_IN"
systemctl daemon-reload
systemctl disable "$SERVICE" >/dev/null 2>&1 || true
systemctl stop "$SERVICE" >/dev/null 2>&1 || true
remove_rules
${REMOVE_TABLE6}
${REMOVE_NFT_DROP_IN}
rm -f "$UNIT_FILE" "$SCRIPT"
systemctl daemon-reload`,
      failed: "OpsCrew's web filter is still on the server.",
      doing: "removing OpsCrew's web filter",
      timeoutMs: 2 * MINUTE,
    });
  }
  // In both modes the unit follows nftables.service (its drop-in). With IPv6 the script also loads
  // OpsCrew's nftables table; IPv4 alone removes one left from before.
  const ipv6 = "ipv6" in p ? p.ipv6 : undefined;
  const dropIpv6 = "removeIpv6" in p && p.removeIpv6 === true;
  const install = "install" in p && p.install !== undefined;
  const script = webFilterScript({
    ipv4: p.ipv4.split(" "),
    ...(ipv6 === undefined ? {} : { ipv6: ipv6.split(" ") }),
  });
  return scripts({
    name: "web-filter",
    params: {
      ...files,
      SCRIPT_B64: base64(script),
      UNIT_B64: base64(WEB_FILTER_UNIT_TEXT),
      DROPIN_B64: base64(WEB_FILTER_DROP_IN_TEXT),
      SCRIPT_SHA256: sha256Hex(script),
      UNIT_SHA256: sha256Hex(WEB_FILTER_UNIT_TEXT),
      DROPIN_SHA256: sha256Hex(WEB_FILTER_DROP_IN_TEXT),
      IPV4: p.ipv4,
      ...(ipv6 === undefined ? {} : { IPV6: ipv6 }),
      NFT_DROP_IN: WEB_FILTER_NFT_DROP_IN,
      NFTDROPIN_B64: base64(WEB_FILTER_NFT_DROP_IN_TEXT),
      NFTDROPIN_SHA256: sha256Hex(WEB_FILTER_NFT_DROP_IN_TEXT),
    },
    helpers:
      ipv6 === undefined
        ? WEB_FILTER_HELPERS
        : `${WEB_FILTER_HELPERS}\n${WEB_FILTER_IPV6_FUNCTIONS}`,
    verify: `  file_is "$SCRIPT" "$SCRIPT_SHA256" || return 1
  file_is "$UNIT_FILE" "$UNIT_SHA256" || return 1
  file_is "$DROP_IN" "$DROPIN_SHA256" || return 1
  file_is "$NFT_DROP_IN" "$NFTDROPIN_SHA256" || return 1
  [ "$(systemctl is-enabled "$SERVICE" 2>/dev/null)" = enabled ] || return 1
  systemctl is-active --quiet "$SERVICE" || return 1
  chain_ok "$IPV4" || return 1
  leading_ok || return 1${
    ipv6 !== undefined ? '\n  table6_ok "$IPV6" || return 1' : dropIpv6 ? `\n${NO_TABLE6}` : ""
  }`,
    snapshot: `if [ -e "$SCRIPT" ]; then echo prev.installed=true; else echo prev.installed=false; fi`,
    // The script installs the rules right away (an atomic change of OpsCrew's chain; Docker keeps
    // running). Only once it worked does Docker start to require the unit, so a failure here never
    // leaves a Docker that cannot start.
    apply: `${WEB_FILTER_BACKEND_CHECK}
if systemctl is-active --quiet docker && ! iptables -w -n -L DOCKER-USER >/dev/null 2>&1; then
  fail "Docker is running but has no DOCKER-USER chain in iptables, so OpsCrew's web filter cannot work. Nothing was changed."
fi
install -d -m 0755 "$(dirname "$SCRIPT")" "$(dirname "$UNIT_FILE")"
printf '%s' "$SCRIPT_B64" | base64 -d | write_file "$SCRIPT" 0755
printf '%s' "$UNIT_B64" | base64 -d | write_file "$UNIT_FILE" 0644
"$SCRIPT" || fail "OpsCrew could not install its web filter (see the message above); Docker was not changed."
install -d -m 0755 "$(dirname "$DROP_IN")"
printf '%s' "$DROPIN_B64" | base64 -d | write_file "$DROP_IN" 0644
${NFT_DROP_IN_WRITE}${dropIpv6 ? IPV6_REMOVAL : ""}systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
# Starting the unit runs the script once more (no change); Docker is not restarted.
systemctl start "$SERVICE"`,
    failed: "OpsCrew's web filter is not in effect.",
    ...(install ? { preApply: applyScript("web-filter.install", {}, "", NFT_INSTALL) } : {}),
    doing: "setting up the web filter for Cloudflare's addresses",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// network: the app's private network, a WireGuard interface (see network.ts)

const NETWORK_HELPERS = `${UFW_HELPERS}
${FILE_IS}`;

/** The removal's parameters: the interface, and the host's OpsCrew interfaces that stay. */
const NetworkRemoveParams = z.strictObject({
  interface: NetworkInterfaceSchema,
  remove: z.literal(true),
  otherInterfaces: words(NetworkInterfaceSchema),
});

/**
 * `network`: the app's WireGuard interface. Its key arrives on stdin only when the agents pass one
 * (the server lacks it or holds another); otherwise the key file must already hold the plan's key.
 * The interface comes up when it is not, again when its address changed, and otherwise takes the
 * new peers through `wg syncconf` without dropping the link. Removed in a teardown or an undo.
 */
function networkScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose !== "setup" || step.params.remove === true) return networkRemoveScripts(step);
  const p = params(step, NetworkStepFieldsSchema);
  const config = networkConfig(p);
  const dropIn = networkDropIn([p.interface, ...p.otherInterfaces]);
  return scripts({
    name: "network",
    params: {
      IFACE: p.interface,
      ADDRESS: p.address,
      PORT: p.port,
      PUBLIC_KEY: p.publicKey,
      UNIT: networkUnit(p.interface),
      WG_DIR: WIREGUARD_DIR,
      CONFIG: networkConfigPath(p.interface),
      KEY_FILE: networkKeyPath(p.interface),
      PSK_DIR: networkPskDir(p.interface),
      SYNC: networkSyncPath(p.interface),
      DROP_IN: NETWORK_DROP_IN,
      CONFIG_B64: base64(config),
      CONFIG_SHA256: sha256Hex(config),
      PEERS_B64: base64(networkPeerSections(p.peers)),
      // What `wg show <if> peers | sort | tr '\n' ' '` prints for exactly these peers.
      PEER_KEYS: p.peers
        .map((peer) => `${peer.publicKey} `)
        .sort()
        .join(""),
      // Peer names that require a 0600 preshared key file under PSK_DIR (never the key values).
      PSK_PEERS: p.peers
        .filter((peer) => peer.presharedKey === true)
        .map((peer) => peer.name)
        .sort()
        .join(" "),
      // Public keys of peers expected to have a live preshared key loaded in WireGuard.
      PSK_PEER_KEYS: p.peers
        .filter((peer) => peer.presharedKey === true)
        .map((peer) => `${peer.publicKey} `)
        .sort()
        .join(""),
      // Peers that left on purpose: only their preshared keys go when the plan carries none.
      REMOVED_PEERS: (p.removedPeers ?? []).join(" "),
      DROPIN_B64: base64(dropIn),
      DROPIN_SHA256: sha256Hex(dropIn),
      SSH_PORT: p.sshPort,
      HOST_IP: hostAddress(p.address),
      POOLS: DOCKER_POOLS.join(" "),
      LOCAL_PORTS: [...new Set(p.localPorts)].sort((a, b) => a - b).join(" "),
      UDP_COMMENT: UFW_NETWORK_COMMENT,
      SSH_COMMENT: UFW_NETWORK_SSH_COMMENT,
      LOCAL_COMMENT: UFW_NETWORK_LOCAL_COMMENT,
    },
    helpers: `${NETWORK_HELPERS}
address_ok() { ip -4 -o addr show dev "$IFACE" 2>/dev/null | grep -qF " inet $ADDRESS "; }
ssh_rule() { echo "in on $IFACE to any port $SSH_PORT proto tcp"; }
local_rule() { echo "from $1 to $HOST_IP port $2 proto tcp"; }
# OpsCrew's rules that let Docker's networks reach this address on a port the plan no longer
# names, as "<network> <port>" (from ufw_added).
stale_local() {
  printf '%s\\n' "$ADDED" | sed -n "s|^ufw allow from \\([0-9./]*\\) to $HOST_IP port \\([0-9]*\\) proto tcp comment '$LOCAL_COMMENT'\\$|\\1 \\2|p" |
    while read -r network port; do
      case " $LOCAL_PORTS " in *" $port "*) ;; *) echo "$network $port" ;; esac
    done
}`,
    verify: `  command -v wg >/dev/null 2>&1 || return 1
  file_is "$CONFIG" "$CONFIG_SHA256" || return 1
  [ -f "$KEY_FILE" ] && [ "$(wg pubkey < "$KEY_FILE" 2>/dev/null)" = "$PUBLIC_KEY" ] || return 1
  [ "$(systemctl is-enabled "$UNIT" 2>/dev/null)" = enabled ] || return 1
  file_is "$DROP_IN" "$DROPIN_SHA256" || return 1
  command -v ufw >/dev/null 2>&1 || return 1
  ADDED=$(ufw_added)
  has_rule "$PORT/udp" || return 1
  has_rule "$(ssh_rule)" || return 1
  for pool in $POOLS; do
    for port in $LOCAL_PORTS; do has_rule "$(local_rule "$pool" "$port")" || return 1; done
  done
  [ -z "$(stale_local)" ] || return 1
  systemctl is-active --quiet "$UNIT" || return 1
  address_ok || return 1
  [ "$(wg show "$IFACE" peers 2>/dev/null | sort | tr '\\n' ' ')" = "$PEER_KEYS" ] || return 1
  if [ -n "$PSK_PEERS" ] || [ -d "$PSK_DIR" ]; then
    for peer_name in $PSK_PEERS; do
      [ -f "$PSK_DIR/$peer_name.psk" ] && [ -s "$PSK_DIR/$peer_name.psk" ] || return 1
    done
    [ "$(wg show "$IFACE" preshared-keys 2>/dev/null | awk '$2 != "(none)" && $2 != "" { print $1 }' | sort | tr '\\n' ' ')" = "$PSK_PEER_KEYS" ] || return 1
  fi
  for peer_name in $REMOVED_PEERS; do
    [ ! -e "$PSK_DIR/$peer_name.psk" ] || return 1
  done`,
    apply: `# The private key and per-peer preshared keys arrive only on standard input, read before
# anything else can read the session's stdin (apt). Only builtins see them; the key files are
# root's alone (0600), and the configuration never holds any key.
key=''
psks_b64=''
IFS= read -r key || true
IFS= read -r psks_b64 || true
case "$key" in
  *[!A-Za-z0-9+/=]*) key=''; psks_b64=''; fail 'The WireGuard key has unexpected characters, so it was not written.' ;;
esac
case "$psks_b64" in
  *[!A-Za-z0-9+/=]*) key=''; psks_b64=''; fail 'The WireGuard preshared keys have unexpected characters, so it was not written.' ;;
esac
command -v ufw >/dev/null 2>&1 || fail "ufw is not installed, so OpsCrew cannot open the private network's port."
if ! is_installed wireguard-tools; then
  apt_get update || fail 'apt-get update failed before OpsCrew changed anything; see ${APT_LOG} on the server.'
  apt_get install wireguard-tools || fail 'Installing wireguard-tools failed; see ${APT_LOG} on the server.'
fi
install -d -m 0700 "$WG_DIR"
if [ -n "$key" ]; then
  if [ "$(printf '%s\\n' "$key" | wg pubkey)" != "$PUBLIC_KEY" ]; then
    key=''
    psks_b64=''
    fail 'The WireGuard key that arrived on standard input is not the one the plan names, so it was not written.'
  fi
  (
    umask 077
    printf '%s\\n' "$key" | write_file "$KEY_FILE" 0600
  )
  key=''
fi
[ -f "$KEY_FILE" ] || fail "No WireGuard key arrived on standard input, and the server has none for $IFACE yet."
[ "$(wg pubkey < "$KEY_FILE")" = "$PUBLIC_KEY" ] || fail "The server's WireGuard key for $IFACE is not the one the plan names, and no key arrived on standard input."
if [ -n "$psks_b64" ]; then
  PSK_TMP="$PSK_DIR.tmp.$$"
  rm -rf "$PSK_TMP"
  install -d -m 0700 "$PSK_TMP"
  (
    umask 077
    printf '%s' "$psks_b64" | base64 -d | while IFS=: read -r peer_name peer_psk || [ -n "$peer_name" ]; do
      [ -n "$peer_name" ] || continue
      case "$peer_name" in
        *[!a-z0-9-]*|'') fail 'A WireGuard preshared key peer name is invalid.' ;;
      esac
      case "$peer_psk" in
        *[!A-Za-z0-9+/=]*|'') fail 'A WireGuard preshared key has unexpected characters.' ;;
      esac
      printf '%s\\n' "$peer_psk" | write_file "$PSK_TMP/$peer_name.psk" 0600
    done
  ) || { rm -rf "$PSK_TMP"; psks_b64=''; exit 3; }
  install -d -m 0700 "$PSK_DIR"
  for psk_file in "$PSK_TMP"/*.psk; do
    [ -f "$psk_file" ] || continue
    mv -f "$psk_file" "$PSK_DIR/\${psk_file##*/}"
  done
  rm -rf "$PSK_TMP"
  psks_b64=''
fi
if [ -n "$PSK_PEERS" ]; then
  for peer_name in $PSK_PEERS; do
    [ -f "$PSK_DIR/$peer_name.psk" ] && [ -s "$PSK_DIR/$peer_name.psk" ] || fail "No WireGuard preshared key arrived for peer $peer_name on $IFACE, and none is on the server yet."
  done
  for psk_file in "$PSK_DIR"/*.psk; do
    [ -f "$psk_file" ] || continue
    base=\${psk_file##*/}
    base=\${base%.psk}
    case " $PSK_PEERS " in
      *" $base "*) ;;
      *) rm -f "$psk_file" ;;
    esac
  done
elif [ -d "$PSK_DIR" ]; then
  # The keys of peers that left on purpose go. Any other key means the computer that made this
  # plan lacks the keys: nothing is deleted then.
  for psk_file in "$PSK_DIR"/*.psk; do
    [ -f "$psk_file" ] || continue
    base=\${psk_file##*/}
    base=\${base%.psk}
    case " $REMOVED_PEERS " in
      *" $base "*) ;;
      *) fail "The server already has WireGuard preshared keys in $PSK_DIR, and this plan carries none. Refusing to remove them; restore your recovery copy (opscrew secrets restore) or run opscrew rotate network." ;;
    esac
  done
  for peer_name in $REMOVED_PEERS; do rm -f "$PSK_DIR/$peer_name.psk"; done
fi
printf '%s' "$CONFIG_B64" | base64 -d | write_file "$CONFIG" 0600
# Docker starts after every OpsCrew interface, and wants them without requiring them.
install -d -m 0755 "$(dirname "$DROP_IN")"
printf '%s' "$DROPIN_B64" | base64 -d | write_file "$DROP_IN" 0644
systemctl daemon-reload
systemctl enable --quiet "$UNIT"
if ! systemctl is-active --quiet "$UNIT"; then
  systemctl start "$UNIT" || fail "WireGuard did not come up on $IFACE; see journalctl -u $UNIT on the server."
elif ! address_ok; then
  # A new address needs the interface brought up again: wg syncconf changes only the peers.
  systemctl restart "$UNIT" || fail "WireGuard did not come up again on $IFACE; see journalctl -u $UNIT on the server."
else
  # The peers change without dropping the link. A configuration without the key would wipe the
  # interface's key, so wg syncconf reads a full one: its key and per-peer preshared keys from
  # their root-only files, in a root-only file that goes right after.
  trap 'rm -f "$SYNC"' EXIT
  (
    umask 077
    {
      printf '[Interface]\\nPrivateKey = '
      cat "$KEY_FILE"
      printf 'ListenPort = %s\\n\\n' "$PORT"
      printf '%s' "$PEERS_B64" | base64 -d | awk -v psk_dir="$PSK_DIR" '
        { print }
        /^# [a-z][a-z0-9-]*$/ {
          f = psk_dir "/" substr($0, 3) ".psk"
          if ((getline psk < f) > 0) {
            print "PresharedKey = " psk
            close(f)
          }
        }
      '
    } > "$SYNC"
  )
  wg syncconf "$IFACE" "$SYNC" || fail "OpsCrew could not update the peers of $IFACE (wg syncconf)."
  rm -f "$SYNC"
fi
# WireGuard's port is open to everyone (it answers nothing without a valid key), and SSH to the
# network's members and devices on the interface. The host's own Docker networks reach the
# services published on the private address, on their ports only: a container calling such a
# port goes through docker-proxy, which ufw's default deny would drop.
ADDED=$(ufw_added)
if ! has_rule "$PORT/udp"; then ufw allow "$PORT/udp" comment "$UDP_COMMENT" >/dev/null; fi
if ! has_rule "$(ssh_rule)"; then ufw allow in on "$IFACE" to any port "$SSH_PORT" proto tcp comment "$SSH_COMMENT" >/dev/null; fi
for pool in $POOLS; do
  for port in $LOCAL_PORTS; do
    if ! has_rule "$(local_rule "$pool" "$port")"; then
      ufw allow from "$pool" to "$HOST_IP" port "$port" proto tcp comment "$LOCAL_COMMENT" >/dev/null
    fi
  done
done
# A port no service publishes there any more is closed to them again.
stale_local | while read -r network port; do
  ufw --force delete allow from "$network" to "$HOST_IP" port "$port" proto tcp >/dev/null
done`,
    failed: "The private network is not as planned on the server.",
    secrets: { names: ["wireguardKey", "wireguardPresharedKeys"], required: false },
    doing: "setting up the private network",
    timeoutMs: 10 * MINUTE,
  });
}

/**
 * The interface's removal: its unit stopped and disabled, its configuration, key and ufw rules
 * gone (OpsCrew's, by comment: its port, SSH on the interface whatever SSH's port was, and the
 * Docker networks' rules to an address no interface that stays has), and Docker's drop-in written
 * for the interfaces that stay, or deleted with the last.
 */
function networkRemoveScripts(step: HostStep): StepScripts {
  const p = params(step, NetworkRemoveParams);
  const dropIn = p.otherInterfaces.length > 0 ? networkDropIn(p.otherInterfaces) : "";
  return scripts({
    name: "network.remove",
    params: {
      IFACE: p.interface,
      PORT: networkPort(p.interface),
      UNIT: networkUnit(p.interface),
      WG_DIR: WIREGUARD_DIR,
      CONFIG: networkConfigPath(p.interface),
      KEY_FILE: networkKeyPath(p.interface),
      PSK_DIR: networkPskDir(p.interface),
      OTHERS: p.otherInterfaces.join(" "),
      DROP_IN: NETWORK_DROP_IN,
      DROPIN_B64: dropIn === "" ? "" : base64(dropIn),
      DROPIN_SHA256: dropIn === "" ? "" : sha256Hex(dropIn),
      UDP_COMMENT: UFW_NETWORK_COMMENT,
      SSH_COMMENT: UFW_NETWORK_SSH_COMMENT,
      LOCAL_COMMENT: UFW_NETWORK_LOCAL_COMMENT,
    },
    helpers: `${NETWORK_HELPERS}
# The SSH ports of OpsCrew's rules on the interface (from ufw_added).
ssh_ports() {
  printf '%s\\n' "$ADDED" | sed -n "s/^ufw allow in on $IFACE to any port \\([0-9]*\\) proto tcp comment '$SSH_COMMENT'\\$/\\1/p"
}
# OpsCrew's rules that let Docker's networks reach an address no interface that stays has, as
# "<network> <address>" (from ufw_added).
local_rules() {
  kept=' '
  for other in $OTHERS; do
    [ -f "$WG_DIR/$other.conf" ] || continue
    kept="$kept$(sed -n 's/^Address = \\([0-9.]*\\)\\/[0-9]*$/\\1/p' "$WG_DIR/$other.conf") "
  done
  printf '%s\\n' "$ADDED" | sed -n "s|^ufw allow from \\([0-9./]*\\) to \\([0-9.]*\\) port \\([0-9]*\\) proto tcp comment '$LOCAL_COMMENT'\\$|\\1 \\2 \\3|p" |
    while read -r network address port; do
      case "$kept" in *" $address "*) ;; *) echo "$network $address $port" ;; esac
    done
}`,
    verify: `  [ "$(systemctl is-enabled "$UNIT" 2>/dev/null)" != enabled ] || return 1
  ! systemctl is-active --quiet "$UNIT" || return 1
  ! ip link show "$IFACE" >/dev/null 2>&1 || return 1
  [ ! -e "$CONFIG" ] && [ ! -e "$KEY_FILE" ] && [ ! -e "$PSK_DIR" ] || return 1
  if command -v ufw >/dev/null 2>&1; then
    ADDED=$(ufw_added)
    ! has_own_rule "$PORT/udp" "$UDP_COMMENT" || return 1
    [ -z "$(ssh_ports)" ] || return 1
    [ -z "$(local_rules)" ] || return 1
  fi
  if [ -n "$DROPIN_SHA256" ]; then file_is "$DROP_IN" "$DROPIN_SHA256"; else [ ! -e "$DROP_IN" ]; fi`,
    apply: `systemctl disable --now --quiet "$UNIT" >/dev/null 2>&1 || true
if ip link show "$IFACE" >/dev/null 2>&1; then ip link delete "$IFACE"; fi
rm -f "$CONFIG" "$KEY_FILE"
rm -rf "$PSK_DIR"
# Only the rules OpsCrew added for this interface go; your own rules stay.
if command -v ufw >/dev/null 2>&1; then
  ADDED=$(ufw_added)
  if has_own_rule "$PORT/udp" "$UDP_COMMENT"; then ufw --force delete allow "$PORT/udp" >/dev/null; fi
  for port in $(ssh_ports); do
    ufw --force delete allow in on "$IFACE" to any port "$port" proto tcp >/dev/null
  done
  local_rules | while read -r network address port; do
    ufw --force delete allow from "$network" to "$address" port "$port" proto tcp >/dev/null
  done
fi
if [ -n "$DROPIN_B64" ]; then
  printf '%s' "$DROPIN_B64" | base64 -d | write_file "$DROP_IN" 0644
else
  rm -f "$DROP_IN"
fi
systemctl daemon-reload`,
    failed: "The private network's interface is still on the server.",
    doing: "removing the private network from the server",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// network-filter: who reaches what Docker publishes on the private address (see network-filter.ts)

const NetworkFilterRemoveParams = z.strictObject({
  interface: FilterInterfaceSchema,
  remove: z.literal(true),
});

/**
 * `network-filter`: the interface's script, the templated unit and Docker's drop-in for the
 * instance. The script installs the rules right away (an atomic change of OpsCrew's chain; Docker
 * keeps running); only once that worked does Docker start to require the unit, so a failure never
 * leaves a Docker that cannot start. An empty rule list keeps the filter with only its default
 * deny; the network's removal (`remove`), a teardown and an undo remove it.
 */
function networkFilterScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose !== "setup" || step.params.remove === true) {
    return networkFilterRemoveScripts(params(step, NetworkFilterRemoveParams).interface);
  }
  const p = params(step, NetworkFilterFieldsSchema);
  const script = networkFilterScript(p);
  const dropIn = networkFilterDropIn(p.interface);
  return scripts({
    name: "network-filter",
    params: {
      IFACE: p.interface,
      SCRIPT: networkFilterScriptPath(p.interface),
      UNIT_FILE: NETWORK_FILTER_UNIT,
      DROP_IN: networkFilterDropInPath(p.interface),
      SERVICE: networkFilterService(p.interface),
      SCRIPT_B64: base64(script),
      UNIT_B64: base64(NETWORK_FILTER_UNIT_TEXT),
      DROPIN_B64: base64(dropIn),
      SCRIPT_SHA256: sha256Hex(script),
      UNIT_SHA256: sha256Hex(NETWORK_FILTER_UNIT_TEXT),
      DROPIN_SHA256: sha256Hex(dropIn),
    },
    helpers: FILE_IS,
    // The script on the server is the plan's (its hash), so its own check compares the chain.
    verify: `  file_is "$SCRIPT" "$SCRIPT_SHA256" || return 1
  file_is "$UNIT_FILE" "$UNIT_SHA256" || return 1
  file_is "$DROP_IN" "$DROPIN_SHA256" || return 1
  [ "$(systemctl is-enabled "$SERVICE" 2>/dev/null)" = enabled ] || return 1
  systemctl is-active --quiet "$SERVICE" || return 1
  "$SCRIPT" --check`,
    apply: `${dockerBackendCheck("OpsCrew's network filter")}
if systemctl is-active --quiet docker && ! iptables -w -n -L DOCKER-USER >/dev/null 2>&1; then
  fail "Docker is running but has no DOCKER-USER chain in iptables, so OpsCrew's network filter cannot work. Nothing was changed."
fi
install -d -m 0755 "$(dirname "$SCRIPT")" "$(dirname "$UNIT_FILE")"
printf '%s' "$SCRIPT_B64" | base64 -d | write_file "$SCRIPT" 0755
printf '%s' "$UNIT_B64" | base64 -d | write_file "$UNIT_FILE" 0644
"$SCRIPT" || fail "OpsCrew could not install its network filter on $IFACE (see the message above); Docker was not changed."
install -d -m 0755 "$(dirname "$DROP_IN")"
printf '%s' "$DROPIN_B64" | base64 -d | write_file "$DROP_IN" 0644
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
# Starting the unit runs the script once more (no change); Docker is not restarted.
systemctl start "$SERVICE"`,
    failed: "OpsCrew's network filter is not in effect.",
    doing: "setting up the private network's filter",
    timeoutMs: 2 * MINUTE,
  });
}

/**
 * `admin-ports` (120): the devices' ufw rules to a native game's pages, OpsCrew's own by their
 * comment on the interface. Before anything changes, a rule to add needs ufw on and denying
 * incoming traffic, and no rule of the user's that is the same: ufw would only change its comment,
 * and a later removal would then take the user's away. The rules to take away go first, and need
 * none of that. A step that is `closing` adds no rule, and with `sayUfwOff` it says when ufw is off.
 */
function adminPortsScripts(step: HostStep): StepScripts {
  const { closing, sayUfwOff, ...fields } = step.params;
  const p =
    fields.remove === true
      ? { ...params(step, AdminPortsRemoveParams), address: "", rules: [] }
      : params({ ...step, params: fields }, NetworkFilterFieldsSchema);
  return scripts({
    name: "admin-ports",
    params: {
      IFACE: p.interface,
      WANT: adminPortRules(p).join(";"),
      COMMENT: UFW_ADMIN_PAGE_COMMENT,
      CLOSING: closing === true,
      SAY_UFW_OFF: sayUfwOff === true,
    },
    helpers: `${UFW_HELPERS}
# The rules to have, and OpsCrew's on the interface now (from ufw_added), as "ufw allow" takes them.
want() { printf '%s\\n' "$WANT" | tr ';' '\\n' | sed '/^$/d' | sort; }
own() { printf '%s\\n' "$ADDED" | sed -n "s/^ufw allow \\(in on $IFACE from .*\\) comment '$COMMENT'\\$/\\1/p" | sort; }
is_in() { printf '%s\\n' "$2" | grep -qxF "$1"; }
missing() { [ "$CLOSING" = true ] || want | while IFS= read -r rule; do is_in "$rule" "$(own)" || echo "$rule"; done; }
extra() { own | while IFS= read -r rule; do is_in "$rule" "$(want)" || echo "$rule"; done; }
denies_incoming() { case "$(ufw_policy INPUT)" in deny|reject) return 0 ;; *) return 1 ;; esac; }`,
    verify: `  ADDED=$(ufw_added)
  [ -z "$(extra)$(missing)" ]`,
    apply: `ADDED=$(ufw_added)
new=$(missing)
if [ -n "$new" ]; then
  command -v ufw >/dev/null 2>&1 || fail 'ufw is not installed on this server, so nothing would keep everyone else away from the admin page. Nothing was changed.'
  ufw_active || fail 'ufw is off on this server, so nothing keeps everyone else away from the admin page. Turn it on ("sudo ufw enable", with SSH allowed first), then run the command again. Nothing was changed.'
  denies_incoming || fail 'ufw does not deny incoming traffic by default on this server, so everyone can reach the admin page. Run "sudo ufw default deny incoming", then run the command again. Nothing was changed.'
  taken=$(printf '%s\\n' "$new" | while IFS= read -r rule; do if has_rule "$rule"; then echo "$rule"; fi; done)
  [ -z "$taken" ] || fail "This server already has your own ufw rule for the same: $taken. Delete it (sudo ufw delete allow $(printf '%s\\n' "$taken" | head -n 1)), then run the command again. Nothing was changed."
fi
# The rules' words are split on purpose.
extra | while IFS= read -r rule; do ufw --force delete allow $rule >/dev/null; done
if [ -n "$new" ]; then
  printf '%s\\n' "$new" | while IFS= read -r rule; do ufw allow $rule comment "$COMMENT" >/dev/null; done
fi
if [ "$SAY_UFW_OFF" = true ] && ! ufw_active; then
  echo "opscrew.note=The firewall ufw is off on this server, so nothing keeps others away from the game's admin pages. Allow SSH in it, then turn it on with: sudo ufw enable"
fi`,
    failed: "The devices that may open the game's admin pages are not as planned in ufw.",
    doing: "setting who may open the game's admin pages",
    timeoutMs: 2 * MINUTE,
  });
}

/**
 * The interface's filter removed: Docker first stops requiring it (it keeps running), then the
 * jump, the chain, the unit instance and the script go, and the templated unit with the last one.
 */
function networkFilterRemoveScripts(iface: string): StepScripts {
  return scripts({
    name: "network-filter.remove",
    params: {
      IFACE: iface,
      SCRIPT: networkFilterScriptPath(iface),
      SCRIPT_PREFIX: NETWORK_FILTER_SCRIPT_PREFIX,
      UNIT_FILE: NETWORK_FILTER_UNIT,
      DROP_IN: networkFilterDropInPath(iface),
      SERVICE: networkFilterService(iface),
      CHAIN: networkFilterChain(iface),
    },
    helpers: `# Another interface's filter still uses the templated unit.
other_filters() {
  for other in "$SCRIPT_PREFIX"wg-opscrew* "$SCRIPT_PREFIX"tailscale0 "$SCRIPT_PREFIX"lb-private; do
    if [ -e "$other" ] && [ "$other" != "$SCRIPT" ]; then return 0; fi
  done
  return 1
}`,
    verify: `  [ ! -e "$SCRIPT" ] && [ ! -e "$DROP_IN" ] || return 1
  [ "$(systemctl is-enabled "$SERVICE" 2>/dev/null)" != enabled ] || return 1
  other_filters || [ ! -e "$UNIT_FILE" ] || return 1
  if command -v iptables >/dev/null 2>&1; then
    ! iptables -w -C DOCKER-USER -j "$CHAIN" 2>/dev/null || return 1
    ! iptables -w -n -L "$CHAIN" >/dev/null 2>&1 || return 1
  fi`,
    apply: `rm -f "$DROP_IN"
systemctl daemon-reload
systemctl disable "$SERVICE" >/dev/null 2>&1 || true
systemctl stop "$SERVICE" >/dev/null 2>&1 || true
if command -v iptables >/dev/null 2>&1; then
  while iptables -w -C DOCKER-USER -j "$CHAIN" 2>/dev/null; do iptables -w -D DOCKER-USER -j "$CHAIN"; done
  if iptables -w -n -L "$CHAIN" >/dev/null 2>&1; then
    iptables -w -F "$CHAIN"
    iptables -w -X "$CHAIN" || fail "Another rule still jumps to OpsCrew's chain $CHAIN; remove that rule, then run the command again."
  fi
fi
rm -f "$SCRIPT"
if ! other_filters; then rm -f "$UNIT_FILE"; fi
systemctl daemon-reload`,
    failed: "OpsCrew's network filter is still on the server.",
    doing: "removing the private network's filter",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// public-ssh: SSH from the public internet, or on the private network only (see public-ssh.ts)

/**
 * Shell functions of the `public-ssh` step and its dead-man capture (with `ufw_added`'s rules in
 * `$ADDED`): `public_lines` (the public rules for the SSH port that are OpsCrew's, as `ufw show
 * added` lists them), `missing` (the wanted rules ufw lacks) and `extra` (OpsCrew's public rules
 * that are not wanted), one rule per line as `ufw allow` takes it.
 */
const PUBLIC_SSH_FUNCTIONS = `public_lines() {
  printf '%s\\n' "$ADDED" | grep -E "^ufw allow ($PORT/tcp|from [0-9a-f.:/]+ to any port $PORT proto tcp) comment '$SSH_COMMENT'\\$" || true
  # On a server OpsCrew created, cloud-init's rule (it has no comment) is OpsCrew's too.
  if [ "$CLOUD" = true ]; then printf '%s\\n' "$ADDED" | grep -xF "ufw allow $PORT/tcp" || true; fi
}
wanted() { case ";$WANT;" in *";$1;"*) return 0 ;; esac; return 1; }
missing() {
  printf '%s\\n' "$WANT" | tr ';' '\\n' | while IFS= read -r rule; do
    if [ -n "$rule" ] && ! has_rule "$rule"; then echo "$rule"; fi
  done
}
extra() {
  public_lines | sed -e 's/^ufw allow //' -e "s/ comment '.*'\\$//" | while IFS= read -r rule; do
    if [ -n "$rule" ] && ! wanted "$rule"; then echo "$rule"; fi
  done
}`;

/**
 * `public-ssh`: opening adds the wanted rules before it takes away OpsCrew's others, so SSH never
 * closes in between; closing needs ufw on and SSH open on the interface first. The dead-man
 * switch puts the rules back as they were when the connection is lost.
 */
function publicSshScripts(step: HostStep): StepScripts {
  const p = params(step, PublicSshFieldsSchema);
  const sp = {
    OPEN: p.open,
    IFACE: p.interface,
    PORT: p.sshPort,
    CLOUD: p.cloudServer,
    WANT: publicSshRules(p).join(";"),
    NETWORK_RULE: networkSshRule(p),
    SSH_COMMENT: UFW_SSH_COMMENT,
  };
  const capture = `ADDED=$(ufw_added)
${PUBLIC_SSH_FUNCTIONS}
{
  cat <<'OPSCREW_UNDO'
${undoPreamble("ufw", "puts the SSH rules back as they were.")}
OPSCREW_UNDO
  public_lines | while IFS= read -r line; do echo "$line >/dev/null 2>&1 || true"; done
  if [ "$OPEN" = true ]; then
    missing | while IFS= read -r rule; do echo "ufw --force delete allow $rule >/dev/null 2>&1 || true"; done
  fi
} > ${DEAD_MAN_DIR}/ufw.undo.sh`;
  return scripts({
    name: "public-ssh",
    params: sp,
    helpers: `${UFW_HELPERS}
${PUBLIC_SSH_FUNCTIONS}`,
    verify: `  command -v ufw >/dev/null 2>&1 || return 1
  ADDED=$(ufw_added)
  [ -z "$(extra)" ] || return 1
  if [ "$OPEN" = true ]; then
    [ -z "$(missing)" ] || return 1
  else
    ufw_active || return 1
    has_rule "$NETWORK_RULE" || return 1
  fi
  ${UFW_UNDO_TIMER}`,
    apply: `command -v ufw >/dev/null 2>&1 || fail 'ufw is not installed, so OpsCrew cannot change who reaches SSH.'
ADDED=$(ufw_added)
if [ "$OPEN" = true ]; then
  # The rule's words are split on purpose.
  missing | while IFS= read -r rule; do ufw allow $rule comment "$SSH_COMMENT" >/dev/null; done
else
  ufw_active || fail 'ufw is off on this server, so closing public SSH in it would change nothing.'
  has_rule "$NETWORK_RULE" || fail "SSH is not open on the private network's interface $IFACE, so OpsCrew does not close public SSH. Run opscrew provision to set the network up first."
fi
# Only OpsCrew's public rules for the SSH port go; the rule on the interface and yours stay.
extra | while IFS= read -r rule; do ufw --force delete allow $rule >/dev/null; done`,
    failed: "SSH is not reachable as planned.",
    deadMan: { step: "ufw", capture, params: sp },
    doing: p.open ? "opening SSH to the public internet again" : "closing public SSH",
    timeoutMs: 5 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// grant: a device's own login to a database (see grant.ts)

/**
 * `grant`: makes, updates or removes a device's login with research R6a's statements, or OpsCrew's
 * monitoring login with research R7's (access `monitor`), through `docker compose exec` as the
 * deploy user. The login's password is the first line of standard input; only builtins see it on
 * the way to the client's standard input. The check asks the engine whether the login exists with
 * the planned access.
 */
function grantScripts(plan: HostPlan, step: HostStep): StepScripts {
  // `rewrite` is the step's, beside the grant's own parameters (a new password: see `scripts`).
  const { rewrite } = params(step, RewriteParams);
  const { rewrite: _, ...grant } = step.params;
  const p = params({ ...step, params: grant }, GrantParamsSchema);
  if (!AppNameSchema.safeParse(plan.app).success) throw invalid(step, "the plan names no app");
  const engine = grantEngine(p);
  const monitor = p.access === "monitor";
  const login = monitor ? "OpsCrew's monitoring login" : "the device's login";
  return scripts({
    name: "grant",
    params: {
      PROJECT: plan.app,
      SERVICE: p.service,
      LOGIN: p.login,
      TITLE: engine.title,
      REMOVE: p.remove,
      WANT: engine.want,
      ROOT_CLIENT: engine.rootClient ?? "",
      PRELUDE: engine.prelude,
      STATE_QUERY: engine.state,
      NEW_PRE: engine.create[0],
      NEW_POST: engine.create[1],
      SET_PRE: engine.update[0],
      SET_POST: engine.update[1],
      ACCESS: engine.access,
      DROP: engine.drop,
      SESSIONS: engine.sessions ?? "",
    },
    helpers: `client() { docker compose -p "$PROJECT" exec -T "$SERVICE" ${engine.client}; }
# Sets $state to the login's state (- when it does not exist); fails when the engine was not read.
read_state() {
  out=$(printf '%s\\n' "$PRELUDE" "$STATE_QUERY" | client) || return 1
  case "$out" in *opscrew-read*) ;; *) return 1 ;; esac
  state=$(printf '%s\\n' "$out" | sed -n 's/^.*opscrew-login=//p' | head -n 1)
  [ -n "$state" ] || state=-
}
# Sets $left to what ends the sessions a removed login still has open; fails when they were not read.
read_sessions() {
  left=''
  [ -z "$SESSIONS" ] || left=$(printf '%s\\n' "$SESSIONS" | client)
}`,
    // A login that is gone while a session of it is open still has its rights there.
    verify: `  read_state || return 1
  if [ "$REMOVE" != true ]; then [ "$state" = "$WANT" ]; return; fi
  [ "$state" = - ] || return 1
  read_sessions || return 1
  [ -z "$left" ]`,
    apply: `pw=''
if [ "$REMOVE" != true ]; then
  # The password, read before anything else can read the session's stdin. Only builtins see it.
  IFS= read -r pw || true
  case "$pw" in
    ''|*[!A-Za-z0-9]*) pw=''; fail "The login's password did not arrive on standard input, so OpsCrew changed nothing." ;;
  esac
fi
read_state || fail "OpsCrew could not read the logins of $SERVICE ($TITLE) with docker compose -p $PROJECT exec; check that the service is running, then try again."
if [ "$REMOVE" = true ]; then
  if [ "$state" != - ]; then
    printf '%s\\n' "$PRELUDE" "$DROP" | client >/dev/null || fail "OpsCrew could not remove the login $LOGIN from $SERVICE ($TITLE)."
  fi
  # A session that ended by itself meanwhile fails its line: the next look says what is left.
  tries=0
  while :; do
    read_sessions || fail "OpsCrew could not read the sessions of the login $LOGIN in $SERVICE ($TITLE)."
    [ -n "$left" ] || break
    tries=$((tries + 1))
    [ "$tries" -le 20 ] || fail "The login $LOGIN is removed from $SERVICE ($TITLE), but a session of it is still open. Try again."
    printf '%s\\n' "$left" | client >/dev/null 2>&1 || true
    sleep 1
  done
  exit 0
fi
if [ "$state" = - ]; then
  pre=$NEW_PRE
  post=$NEW_POST
else
  pre=$SET_PRE
  post=$SET_POST
fi
if ! { printf '%s\\n' "$PRELUDE"; printf '%s%s%s\\n' "$pre" "$pw" "$post"; printf '%s\\n' "$ACCESS"; } | client >/dev/null; then
  pw=''
  fail "OpsCrew could not set up the login $LOGIN in $SERVICE ($TITLE)."
fi
pw=''`,
    failed: p.remove
      ? `${upperFirst(login)} is still in the database, or a session of it is still open.`
      : `${upperFirst(login)} does not have the planned access.`,
    rewrite: rewrite === true,
    secrets: p.remove
      ? undefined
      : { names: [monitor ? "monitoringPostgresPassword" : "grantPassword"], required: true },
    asDeploy: true,
    doing: p.remove
      ? `removing ${login} from ${p.service}`
      : monitor
        ? `setting up ${login} in ${p.service}`
        : `giving ${login} access to ${p.service}`,
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// unattended-upgrades

/** Undo of a package step: remove the package OpsCrew installed, or turn off the service it turned on. */
const PackageUndoParams = z.object({ removePackage: z.boolean(), disableService: z.boolean() });

function upgradesScripts(purpose: HostPlan["purpose"], step: HostStep): StepScripts {
  if (purpose === "undo") {
    const p = params(step, PackageUndoParams);
    return scripts({
      name: "unattended-upgrades.undo",
      params: {
        CONF: AUTO_UPGRADES_FILE,
        REMOVE_PACKAGE: p.removePackage,
        DISABLE_SERVICE: p.disableService,
      },
      verify: `  [ ! -e "$CONF" ] || return 1
  if [ "$REMOVE_PACKAGE" = true ]; then ! is_installed unattended-upgrades || return 1; fi
  if [ "$DISABLE_SERVICE" = true ]; then [ "$(systemctl is-enabled unattended-upgrades 2>/dev/null)" != enabled ] || return 1; fi`,
      apply: `rm -f "$CONF"
if [ "$DISABLE_SERVICE" = true ]; then systemctl disable --now unattended-upgrades.service >/dev/null 2>&1 || true; fi
if [ "$REMOVE_PACKAGE" = true ] && is_installed unattended-upgrades; then apt_get remove unattended-upgrades; fi`,
      failed: "OpsCrew's automatic-update settings are still there.",
      doing: "removing OpsCrew's automatic-update settings",
      timeoutMs: 10 * MINUTE,
    });
  }
  return scripts({
    name: "unattended-upgrades",
    params: { CONF: AUTO_UPGRADES_FILE },
    verify: `  is_installed unattended-upgrades || return 1
  dump=$(apt-config dump 2>/dev/null) || return 1
  printf '%s\\n' "$dump" | grep -qx 'APT::Periodic::Update-Package-Lists "1";' || return 1
  printf '%s\\n' "$dump" | grep -qx 'APT::Periodic::Unattended-Upgrade "1";' || return 1
  [ "$(systemctl is-enabled unattended-upgrades 2>/dev/null)" = enabled ] || return 1`,
    snapshot: `if is_installed unattended-upgrades; then echo prev.installed=true; else echo prev.installed=false; fi
if [ -e "$CONF" ]; then echo prev.file=present; else echo prev.file=absent; fi
if [ "$(systemctl is-enabled unattended-upgrades 2>/dev/null)" = enabled ]; then echo prev.serviceEnabled=true; else echo prev.serviceEnabled=false; fi`,
    apply: `if ! is_installed unattended-upgrades; then apt_get update; apt_get install unattended-upgrades; fi
dump=$(apt-config dump 2>/dev/null) || dump=''
if ! printf '%s\\n' "$dump" | grep -qx 'APT::Periodic::Unattended-Upgrade "1";' || ! printf '%s\\n' "$dump" | grep -qx 'APT::Periodic::Update-Package-Lists "1";'; then
  printf '%s\\n' '// Managed by OpsCrew: automatic security updates.' 'APT::Periodic::Update-Package-Lists "1";' 'APT::Periodic::Unattended-Upgrade "1";' | write_file "$CONF" 0644
fi
systemctl enable --now unattended-upgrades.service >/dev/null`,
    failed:
      "Automatic security updates are not on after the change (another file in /etc/apt/apt.conf.d may turn them off).",
    doing: "turning on automatic security updates",
    timeoutMs: 10 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// sysctl: the kernel settings the apps' services need, each a minimum

/** `key=value` words, space-separated: `vm.max_map_count=262144`. */
const SettingsSchema = z.string().regex(/^([a-z0-9_.]+=\d{1,10}( [a-z0-9_.]+=\d{1,10})*)?$/);

const SysctlParams = z.object({ settings: SettingsSchema.refine((text) => text !== "") });
const SysctlUndoParams = z.object({ restore: SettingsSchema });

/** The value OpsCrew's file sets for `$k`, empty when it sets none. */
const SYSCTL_HELPERS = `file_value() { [ -f "$FILE" ] && awk -F ' = ' -v k="$1" '$1 == k { v = $2 } END { print v }' "$FILE"; }`;

function sysctlScripts(purpose: HostPlan["purpose"], step: HostStep): StepScripts {
  if (purpose === "undo") {
    const p = params(step, SysctlUndoParams);
    return scripts({
      name: "sysctl.undo",
      params: { FILE: SYSCTL_FILE, RESTORE: p.restore },
      verify: `  [ ! -e "$FILE" ]`,
      apply: `rm -f "$FILE"
for s in $RESTORE; do sysctl -w "$s" >/dev/null || true; done`,
      failed: `${SYSCTL_FILE} is still there.`,
      doing: "removing OpsCrew's kernel settings",
      timeoutMs: MINUTE,
    });
  }
  const p = params(step, SysctlParams);
  return scripts({
    name: "sysctl",
    params: { FILE: SYSCTL_FILE, SETTINGS: p.settings },
    helpers: SYSCTL_HELPERS,
    verify: `  for s in $SETTINGS; do
    k=\${s%%=*}; v=\${s#*=}
    live=$(sysctl -n "$k" 2>/dev/null) || return 1
    [ "$live" -ge "$v" ] || return 1
    kept=$(file_value "$k")
    [ -n "$kept" ] && [ "$kept" -ge "$v" ] || return 1
  done`,
    snapshot: `values=''
for s in $SETTINGS; do k=\${s%%=*}; values="$values\${values:+ }$k=$(sysctl -n "$k" 2>/dev/null)"; done
echo "prev.values=$values"`,
    apply: `lines=''
for s in $SETTINGS; do
  k=\${s%%=*}; v=\${s#*=}
  # A higher value the server already uses stays.
  live=$(sysctl -n "$k")
  if [ "$live" -gt "$v" ]; then v=$live; fi
  lines="$lines$k = $v
"
done
printf '# Managed by OpsCrew: kernel settings the services of its apps need.\\n%s' "$lines" | write_file "$FILE" 0644
sysctl -p "$FILE" >/dev/null`,
    failed: "The kernel settings are not in effect after the change.",
    doing: "raising the kernel settings the app's services need",
    timeoutMs: MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// ipv6-forwarding: lets the apps' deploys make a Docker network with IPv6

function ipv6ForwardingScripts(purpose: HostPlan["purpose"]): StepScripts {
  const undo = purpose === "undo";
  return scripts({
    name: undo ? "ipv6-forwarding.undo" : "ipv6-forwarding",
    params: { FILE: IPV6_APPROVED_FILE },
    verify: undo ? '  [ ! -e "$FILE" ]' : '  [ -f "$FILE" ]',
    apply: undo
      ? 'rm -f "$FILE"'
      : `printf '# Managed by OpsCrew: deploys may turn IPv6 forwarding on.\\n' | write_file "$FILE" 0644`,
    failed: undo
      ? `${IPV6_APPROVED_FILE} is still there.`
      : `${IPV6_APPROVED_FILE} could not be written.`,
    doing: undo ? "taking back IPv6 forwarding" : "allowing IPv6 forwarding",
    timeoutMs: MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// data-volume: a storage server's volume, mounted and never reformatted (see data-volume.ts)

/** Shell functions of the `data-volume` step, on a volume and on a user's folder alike. */
const DATA_VOLUME_HELPERS = `GIB=${GIB}
marker_text() {
  head -c 256 "$MARKER_FILE" 2>/dev/null | head -n 1
}
# Writes the marker, or stops when the one there names another app or server.
mark() {
  if [ -e "$MARKER_FILE" ]; then
    found_marker=$(marker_text)
    [ "$found_marker" = "$MARKER" ] || fail "$1 is marked \\"$found_marker\\", not \\"$MARKER\\": it belongs to another app or server, so OpsCrew writes nothing to it. Check that the plan names the right volume or folder."
  else
    printf '%s\\n' "$MARKER" | write_file "$MARKER_FILE" 0644
  fi
}`;

/** Shell functions of the `data-volume` step on a created server's volume. */
const VOLUME_HELPERS = `${DATA_VOLUME_HELPERS}
SLACK=${DATA_VOLUME_GROW_SLACK}
# What blkid -p finds on $1, as KEY=value lines in probed, its exit code in probe_rc (2: nothing).
probe() {
  probe_rc=0
  probed=$(blkid -p -o export "$1") || probe_rc=$?
}
tag() {
  printf '%s\\n' "$probed" | sed -n "s/^$1=//p" | head -n 1
}
# The size in bytes of the disk $1, or nothing.
disk_bytes() {
  b=$(lsblk -bdnro SIZE "$1" 2>/dev/null) || return 0
  case "$b" in ''|*[!0-9]*) ;; *) printf '%s\\n' "$b" ;; esac
}
# The size in bytes of the ext4 file system on $1, or nothing.
fs_bytes() {
  dumpe2fs -h "$1" 2>/dev/null | awk -F: '/^Block count:/ { c = $2 } /^Block size:/ { s = $2 } END { if (c > 0 && s > 0) printf "%.0f\\n", c * s }'
}
# Whether a disk of $1 bytes is the plan's size, give or take 1 GiB. Sizes are GiB: a provider
# that sized volumes in decimal GB would be more than 1 GiB short from 15 GB on, and fail closed.
planned_size() {
  d=$(($1 - SIZE_BYTES))
  [ "$d" -le "$GIB" ] && [ "$d" -ge "-$GIB" ]
}
fstab_line() {
  printf 'UUID=%s %s ext4 %s 0 2\\n' "$1" "$MOUNT_POINT" "$OPTIONS"
}`;

/** The `data-volume` step on a created server: find the disk, format only an empty one, mount, mark, grow. */
function volumeScripts(p: Extract<DataVolumeParams, { devicePath: string }>): StepScripts {
  return scripts({
    name: "data-volume",
    params: {
      DEVICE: p.devicePath,
      SIZE_BYTES: p.sizeBytes,
      MOUNT_POINT: p.mountPoint,
      MARKER: p.marker,
      MARKER_FILE: `${p.mountPoint}/${DATA_VOLUME_MARKER_FILE}`,
      LABEL: DATA_VOLUME_LABEL,
      OPTIONS: DATA_VOLUME_FSTAB_OPTIONS,
    },
    helpers: VOLUME_HELPERS,
    verify: `  [ -e "$DEVICE" ] || return 1
  dev=$(readlink -f "$DEVICE")
  mountpoint -q "$MOUNT_POINT" || return 1
  src=$(findmnt -nvo SOURCE --mountpoint "$MOUNT_POINT") || return 1
  [ "$(readlink -f "$src")" = "$dev" ] || return 1
  probe "$dev"
  [ "$probe_rc" = 0 ] && [ "$(tag TYPE)" = ext4 ] && [ "$(tag LABEL)" = "$LABEL" ] || return 1
  grep -qxF "$(fstab_line "$(tag UUID)")" /etc/fstab || return 1
  [ "$(marker_text)" = "$MARKER" ] || return 1
  bytes=$(disk_bytes "$dev")
  fs=$(fs_bytes "$dev")
  [ -n "$bytes" ] && [ -n "$fs" ] && planned_size "$bytes" || return 1
  [ $((bytes - fs)) -le "$SLACK" ]`,
    apply: `[ -e "$DEVICE" ] || fail "The volume's disk $DEVICE is not on the server, so OpsCrew changed nothing. Check in your provider's console that the volume is attached to this server, then run the command again."
dev=$(readlink -f "$DEVICE")
# Never guess a disk: only the device path the plan names, and only a whole, unused one.
tree=$(lsblk -nrpo NAME,TYPE,MOUNTPOINT "$dev" 2>/dev/null) || fail "$DEVICE ($dev) is not a disk lsblk can read, so OpsCrew changed nothing."
if printf '%s\\n' "$tree" | awk '$3 == "/" { r = 1 } END { exit !r }'; then
  fail "$DEVICE ($dev) holds the server's root file system. OpsCrew never touches the root disk, so it changed nothing; check the volume's device path."
fi
type=$(printf '%s\\n' "$tree" | awk 'NR == 1 { print $2 }')
mnt=$(printf '%s\\n' "$tree" | awk 'NR == 1 { print $3 }')
[ "$type" = disk ] || fail "$DEVICE ($dev) is a $type, not a whole disk, so OpsCrew changed nothing."
others=$(printf '%s\\n' "$tree" | awk 'NR > 1 { printf "%s%s", s, $1; s = ", " }')
[ -z "$others" ] || fail "$DEVICE ($dev) has partitions or other devices on it ($others). OpsCrew formats only an empty disk and mounts only its own, so it changed nothing."
bytes=$(disk_bytes "$dev")
[ -n "$bytes" ] || fail "OpsCrew could not read the size of $DEVICE ($dev), so it changed nothing."
planned_size "$bytes" || fail "$DEVICE ($dev) is $bytes bytes, but the plan's volume is $SIZE_BYTES bytes, so OpsCrew changed nothing. Check that the infrastructure plan was applied and that the device path is this volume's."
if [ -n "$mnt" ] && [ "$mnt" != "$MOUNT_POINT" ]; then
  fail "$DEVICE ($dev) is mounted at $mnt, so OpsCrew changed nothing. Unmount it, then run the command again."
fi
if [ "$mnt" != "$MOUNT_POINT" ]; then
  if mountpoint -q "$MOUNT_POINT"; then fail "Another disk is mounted at $MOUNT_POINT, so OpsCrew changed nothing."; fi
  [ ! -d "$MOUNT_POINT" ] || [ -z "$(ls -A "$MOUNT_POINT")" ] || fail "$MOUNT_POINT already holds files on the root disk, so OpsCrew changed nothing. Move them away, then run the command again."
fi
existing=$(awk -v m="$MOUNT_POINT" '$1 !~ /^#/ && $2 == m { print $1 }' /etc/fstab)
# Never reformat: format only a disk blkid finds nothing on, and never with -F.
probe "$dev"
case "$probe_rc" in
  0) ;;
  2)
    [ -z "$existing" ] || fail "/etc/fstab already has a line for $MOUNT_POINT ($existing), so OpsCrew changed nothing. Remove it, then run the command again."
    out=$(mkfs.ext4 -q -L "$LABEL" "$dev" 2>&1 </dev/null) || fail "mkfs.ext4 could not format $DEVICE ($dev): $(printf '%s\\n' "$out" | tail -n 1)"
    probe "$dev"
    [ "$probe_rc" = 0 ] || fail "blkid finds nothing on $DEVICE ($dev) after formatting it."
    ;;
  *) fail "blkid could not tell what is on $DEVICE ($dev) (exit code $probe_rc), so OpsCrew changed nothing." ;;
esac
pttype=$(tag PTTYPE)
fstype=$(tag TYPE)
label=$(tag LABEL)
[ -z "$pttype" ] || fail "$DEVICE ($dev) holds a $pttype partition table, so OpsCrew changed nothing: it formats only an empty disk."
[ -n "$fstype" ] || fail "$DEVICE ($dev) holds data blkid gives no file system type for, so OpsCrew changed nothing."
[ "$fstype" = ext4 ] || fail "$DEVICE ($dev) holds a $fstype file system, so OpsCrew changed nothing: it mounts only ext4 labelled $LABEL."
[ "$label" = "$LABEL" ] || fail "$DEVICE ($dev) holds an ext4 file system labelled \\"$label\\", not $LABEL, so it is not OpsCrew's and OpsCrew changed nothing."
uuid=$(tag UUID)
case "$uuid" in ''|*[!0-9a-f-]*) fail "blkid gives no usable UUID for $DEVICE ($dev)." ;; esac
line=$(fstab_line "$uuid")
if ! grep -qxF "$line" /etc/fstab; then
  [ -z "$existing" ] || fail "/etc/fstab already has a line for $MOUNT_POINT ($existing) that is not this volume's, so OpsCrew did not mount it. Remove that line, then run the command again."
  { cat /etc/fstab; if [ -n "$(tail -c 1 /etc/fstab)" ]; then echo; fi; printf '%s\\n' "$line"; } | write_file /etc/fstab 0644
  systemctl daemon-reload
fi
if [ "$mnt" != "$MOUNT_POINT" ]; then
  install -d -m 0755 "$MOUNT_POINT"
  # Immutable while empty: with the volume missing, nothing can be written to the root disk there.
  chattr +i "$MOUNT_POINT" || fail "OpsCrew could not make the empty folder $MOUNT_POINT immutable (chattr +i), so it did not mount the volume. Check that the root file system supports file attributes (ext4 and xfs do), then run the command again."
  mount "$MOUNT_POINT" || fail "The volume did not mount at $MOUNT_POINT. Check the server's log for the mount error (journalctl -b -t kernel), then run the command again."
  mountpoint -q "$MOUNT_POINT" || fail "The volume did not mount at $MOUNT_POINT. Check the server's log for the mount error (journalctl -b -t kernel), then run the command again."
fi
mark "The volume at $MOUNT_POINT"
fs=$(fs_bytes "$dev")
[ -n "$fs" ] || fail "OpsCrew could not read the size of the file system on $DEVICE ($dev)."
if [ $((bytes - fs)) -gt "$SLACK" ]; then
  # ext4 grows while mounted.
  out=$(resize2fs "$dev" 2>&1) || fail "resize2fs could not grow the file system on $DEVICE ($dev): $(printf '%s\\n' "$out" | tail -n 1)"
fi`,
    failed: `The volume is not mounted at ${p.mountPoint} with OpsCrew's marker, its /etc/fstab line and its full size.`,
    doing: "mounting the storage volume",
    timeoutMs: 30 * MINUTE,
  });
}

/** The `data-volume` step on a server the user owns: check the user's folder and mark it. */
function dirScripts(p: Extract<DataVolumeParams, { dir: string }>): StepScripts {
  return scripts({
    name: "data-volume.dir",
    params: {
      DIR: p.dir,
      MOUNT: p.mount,
      MARKER: p.marker,
      MARKER_FILE: `${p.dir}/${DATA_VOLUME_MARKER_FILE}`,
    },
    helpers: `${DATA_VOLUME_HELPERS}
# Prints what to fix about the first folder from $1 up to / that is not root's or that its group
# or others can write to; fails when there is none.
unsafe_folder() {
  d=$1
  while :; do
    info=$(stat -c '%u %a' "$d" 2>/dev/null) || { printf 'OpsCrew could not read who owns %s\\n' "$d"; return 0; }
    uid=\${info% *}
    mode=\${info#* }
    if [ "$uid" != 0 ]; then printf '%s belongs to user id %s, not root. Run chown root:root %s\\n' "$d" "$uid" "$d"; return 0; fi
    case "$mode" in *[2367][0-7]|*[2367]) printf '%s can be written by its group or by others (mode %s). Run chmod go-w %s\\n' "$d" "$mode" "$d"; return 0 ;; esac
    if [ "$d" = / ]; then return 1; fi
    d=$(dirname "$d")
  done
}`,
    verify: `  [ -d "$DIR" ] && [ "$(readlink -f "$DIR")" = "$DIR" ] || return 1
  if unsafe_folder "$DIR" >/dev/null; then return 1; fi
  [ "$MOUNT" != true ] || mountpoint -q "$DIR" || return 1
  [ "$(marker_text)" = "$MARKER" ]`,
    apply: `[ -d "$DIR" ] || fail "OpsCrew changed nothing: $DIR does not exist on the server. Make it (owned by root, mode 0755), then run the command again."
real=$(readlink -f "$DIR")
[ "$real" = "$DIR" ] || fail "OpsCrew changed nothing: $DIR goes through a symbolic link (it is $real). Name the real folder in dir, then run the command again."
if problem=$(unsafe_folder "$DIR"); then fail "OpsCrew changed nothing: $problem, then run the command again."; fi
if [ "$MOUNT" = true ] && ! mountpoint -q "$DIR"; then
  fail "OpsCrew changed nothing: $DIR is not a mount point, and the plan says mount: true. Mount your disk there (with its /etc/fstab line) or set mount: false, then run the command again."
fi
avail=$(df -P -B1 "$DIR" | awk 'NR == 2 { print $4 }')
case "$avail" in ''|*[!0-9]*) fail "OpsCrew could not read the free space in $DIR, so it changed nothing." ;; esac
[ "$avail" -ge "$GIB" ] || fail "OpsCrew changed nothing: $DIR has $avail bytes free, and the storage folder needs at least 1 GiB. Free some space there, then run the command again."
mark "$DIR"`,
    failed: `${p.dir} is not checked and marked as the storage folder.`,
    doing: "checking the storage folder",
    timeoutMs: MINUTE,
  });
}

function dataVolumeScripts(step: HostStep): StepScripts {
  const p = params(step, DataVolumeParamsSchema);
  return "dir" in p ? dirScripts(p) : volumeScripts(p);
}

// ---------------------------------------------------------------------------------------------
// storage: a storage server's SFTP login for its app, and its storage edge (see storage.ts)

/** The storage edge's files: at the top of its folder, never named as its keys folder. */
const STORAGE_FILE_RULES: FileRules = {
  name: AddonFileNameSchema,
  text: ComposeTextSchema,
  reserved: new Set([STORAGE_KEYS_FOLDER]),
  required: "compose.yaml",
};

/**
 * The dead-man capture of the SFTP login's drop-in, on the `sshd` step's switch: the undo puts the
 * drop-in back as it is now (or removes it) and brings sshd back. The copy is the switch's
 * `sshd.prev`, which the cancel removes.
 */
const STORAGE_SSHD_CAPTURE = `if [ -f ${STORAGE_DROP_IN} ]; then cp -p ${STORAGE_DROP_IN} ${DEAD_MAN_DIR}/sshd.prev; else rm -f ${DEAD_MAN_DIR}/sshd.prev; fi
cat > ${DEAD_MAN_DIR}/sshd.undo.sh <<'OPSCREW_UNDO'
${undoPreamble("sshd", "puts the previous SSH settings of the storage server's SFTP login back.")}
if [ -f ${DEAD_MAN_DIR}/sshd.prev ]; then cp -p ${DEAD_MAN_DIR}/sshd.prev ${STORAGE_DROP_IN}; else rm -f ${STORAGE_DROP_IN}; fi
systemctl reset-failed ssh.service sshd.service >/dev/null 2>&1 || true
systemctl reload-or-restart ssh.service >/dev/null 2>&1 || systemctl reload-or-restart sshd.service >/dev/null 2>&1 || true
OPSCREW_UNDO`;

/** Shell functions of the `storage` step, for both kinds. */
const STORAGE_HELPERS = `${COMPOSE_HELPERS}
${publicNetworkShell({ notice: "opscrew.note=" }).join("\n")}
marker_ok() { [ "$(head -c 256 "$MARKER_FILE" 2>/dev/null | head -n 1)" = "$MARKER" ]; }
owner_text() { head -c 256 "$OWNER_FILE" 2>/dev/null | head -n 1; }
group_gid() { getent group "$GROUP" 2>/dev/null | cut -d: -f3; }
# Whether $1 is a folder, not a link, whose owner, group and mode are $2.
dir_as() { [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%U:%G:%a' "$1" 2>/dev/null)" = "$2" ]; }
# Makes the folder $1, never through a link, with the owner $2 and the mode $3.
make_dir() {
  if [ -L "$1" ]; then fail "$1 is a symbolic link; OpsCrew does not follow it."; fi
  install -d -m "$3" "$1"
  chown "$2" "$1"
  chmod "$3" "$1"
}
sums_ok() {
  for entry in $MANIFEST; do [ "$(sum_of "$DIR/\${entry%%:*}")" = "\${entry#*:}" ] || return 1; done
}
caddy_answers() {
  curl -s -o /dev/null -D - --max-time 5 -H "Host: $SITE" http://127.0.0.1/ 2>/dev/null | tr -d '\\r' | grep -qix 'server: caddy'
}`;

/** Shell functions of the `storage` step's SFTP login. */
const SFTP_HELPERS = `# In the group, home /, no shell, and no usable password.
user_ok() {
  entry=$(getent passwd "$USER_NAME" 2>/dev/null) || return 1
  [ "$(printf '%s\\n' "$entry" | cut -d: -f4,6,7)" = "$GID:/:$NOLOGIN" ] || return 1
  passwd -S "$USER_NAME" 2>/dev/null | awk '{ exit !($2 == "L") }'
}
keys_ok() {
  dir_as "$KEYS_DIR" root:root:755 && [ -f "$KEYS_FILE" ] && [ ! -L "$KEYS_FILE" ] || return 1
  _want=$(if [ -n "$PREVIOUS_KEY_LINE" ]; then printf '%s\\n%s' "$KEY_LINE" "$PREVIOUS_KEY_LINE"; else printf '%s' "$KEY_LINE"; fi)
  [ "$(stat -c '%U:%G:%a' "$KEYS_FILE" 2>/dev/null)" = root:root:644 ] && [ "$(cat "$KEYS_FILE")" = "$_want" ]
}
dropin_ok() { [ -f "$DROPIN" ] && [ "$(sum_of "$DROPIN")" = "$DROPIN_SHA256" ]; }
# sshd gives the SFTP user the drop-in's chroot, command and key file: no file read before it and
# no Match block takes precedence.
effective_ok() {
  eff=$(sshd -T -C "user=$USER_NAME,host=localhost,addr=127.0.0.1" 2>/dev/null) || return 1
  for key in chrootdirectory forcecommand authorizedkeysfile; do
    want=$(printf '%s' "$DROPIN_B64" | base64 -d | awk -v k="$key" 'tolower($1) == k { $1 = ""; sub(/^ /, ""); print }')
    printf '%s\\n' "$eff" | grep -qxF "$key $want" || return 1
  done
}`;

/**
 * The `storage` step's checks before it makes anything: the marked storage folder, and a server
 * that is not another app's (its record, then for `links` the SFTP user and the deploy user, and
 * the edge's folder) with the planned group id.
 */
function storagePrecheck(links: boolean): string {
  return `marker_ok || fail "OpsCrew changed nothing: $MARKER_FILE does not say \\"$MARKER\\", so $ROOT is not the storage folder set up for this app and server (or its volume is not mounted). Run opscrew provision again: it sets the folder up first."
owner=$(owner_text)
if [ -n "$owner" ] && [ "$owner" != "$APP" ]; then
  fail "OpsCrew changed nothing: this server is the storage server of the OpsCrew app \\"$owner\\" ($OWNER_FILE), and a storage server holds one app's files. Give this app a storage server of its own."
fi
taken() {
  fail "OpsCrew changed nothing: $1 is already on this server, and OpsCrew's record $OWNER_FILE does not name \\"$APP\\", so it is not this app's. Remove it or use another server, then run the command again."
}
if [ "$owner" != "$APP" ]; then${
    links
      ? `
  if getent passwd "$USER_NAME" >/dev/null 2>&1; then taken "the user $USER_NAME"; fi`
      : ""
  }
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then taken "$DIR"; fi
fi
gid=$(group_gid)
if [ -n "$gid" ] && [ "$gid" != "$GID" ]; then
  fail "OpsCrew changed nothing: the group $GROUP has gid $gid, not $GID as planned. Run opscrew provision again for a fresh plan."
fi${
    links
      ? `
id -u "$DEPLOY" >/dev/null 2>&1 || fail "OpsCrew changed nothing: the user $DEPLOY is not on this server, and the storage edge's link verifier runs as it. Run opscrew provision again: it sets the deploy user up first."`
      : ""
  }
install -d -m 0700 ${OPSCREW_DIR}
[ "$owner" = "$APP" ] || printf '%s\\n' "$APP" | write_file "$OWNER_FILE" 0600
[ -n "$gid" ] || groupadd --system --gid "$GID" "$GROUP" || fail "groupadd could not make the group $GROUP with gid $GID; another group may have taken it since the plan. Run opscrew provision again for a fresh plan."`;
}

/** The storage edge: its folder and files, Docker Compose, then Caddy answering. */
function storageEdge(links: boolean): string {
  return `make_dir "$DIR" root:root 0755
${
  links
    ? `# Before Compose starts: Docker would make the folder it mounts root's, and the deploy login writes there.
make_dir "$DIR/${STORAGE_KEYS_FOLDER}" "$DEPLOY:$(id -gn "$DEPLOY")" 0700`
    : `docker network inspect "$NETWORK" >/dev/null 2>&1 || docker network create "$NETWORK" >/dev/null`
}
public_network ${STORAGE_PUBLIC_NETWORK} "$PROJECT"
for entry in $FILES; do
  path=\${entry%%:*}
  if [ -L "$DIR/$path" ]; then fail "$DIR/$path is a symbolic link; OpsCrew does not follow it."; fi
  printf '%s' "\${entry#*:}" | base64 -d | write_file "$DIR/$path" 0644
done
sums_ok || fail "The storage edge's files on the server are not the planned ones, so OpsCrew stopped."
compose up -d --wait --wait-timeout 300 --remove-orphans --quiet-pull >/dev/null 2>&1 || fail "The storage edge was not up within five minutes (docker compose up --wait failed). See docker compose -p $PROJECT ps and logs on the server."
public_network_check ${STORAGE_PUBLIC_NETWORK} "$PROJECT"
# Caddy's network before this one, which Compose no longer names.
docker network rm "\${PROJECT}_default" >/dev/null 2>&1 || true
tries=0
until caddy_answers; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || fail "Caddy on the storage edge did not answer on port 80 within a minute. See docker compose -p $PROJECT logs caddy on the server."
  sleep 2
done`;
}

/**
 * `storage` (feature 076, plan designs 5 and 7): nothing is made unless the storage folder carries
 * the `data-volume` step's marker for this app and server, and the server is no other app's (see
 * {@link storagePrecheck}). Then the record of the app ({@link STORAGE_OWNER_FILE}) and the group
 * {@link STORAGE_GROUP} with the planned gid, and:
 * - `sftp-links`: before the dead-man switch, the user {@link STORAGE_SFTP_USER}, its chroot
 *   `<root>/<app>` and its `files` folder, and its key file; under the switch, its drop-in, checked
 *   with `sshd -t` and against `sshd -T` for the user, then sshd reloaded; after the switch, the
 *   edge with its keys folder;
 * - `s3`: Garage's folder `<root>/<app>/garage`, then the edge with its external network.
 *
 * The edge's files are written from the script's `FILES` (`<path>:<base64>`; none holds a secret)
 * and compared by their SHA-256 (`MANIFEST`). The check is all of it, the edge's services running
 * and Caddy answering on port 80.
 */
function storageScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (step.params.remove === true) {
    const r = params(step, StorageRemoveParamsSchema);
    if (r.deleteData && plan.deleteData !== true) {
      throw invalid(step, "deleteData");
    }
    const keysDir = STORAGE_KEYS_FILE.slice(0, STORAGE_KEYS_FILE.lastIndexOf("/"));
    const script = [
      'if [ -f "$DIR/compose.yaml" ]; then',
      '  docker compose -p "$PROJECT" -f "$DIR/compose.yaml" down -v >/dev/null 2>&1 || true',
      "fi",
      'rm -rf "$DIR"',
      'docker network rm "$NETWORK" >/dev/null 2>&1 || true',
      `docker network rm ${STORAGE_PUBLIC_NETWORK} >/dev/null 2>&1 || true`,
      'rm -f "$DROP_IN" "$KEYS_FILE"',
      'rmdir "$KEYS_DIR" >/dev/null 2>&1 || true',
      "if command -v sshd >/dev/null 2>&1 && sshd -t >/dev/null 2>&1; then",
      "  systemctl reload ssh >/dev/null 2>&1 || systemctl reload sshd >/dev/null 2>&1 || true",
      "fi",
      'if getent passwd "$SFTP_USER" >/dev/null 2>&1; then userdel "$SFTP_USER" >/dev/null 2>&1 || true; fi',
      'if getent group "$GROUP" >/dev/null 2>&1; then groupdel "$GROUP" >/dev/null 2>&1 || true; fi',
      'rm -f "$OWNER_FILE"',
      'if [ "$DELETE_DATA" = "1" ] && [ -n "$APP" ]; then',
      '  rm -rf "$ROOT/$APP"',
      '  rm -f "$ROOT/$MARKER_FILE"',
      "fi",
    ].join("\n");
    return scripts({
      name: "storage.undo",
      doing: "Removing the storage server setup",
      failed: "The storage server setup could not be removed cleanly.",
      timeoutMs: 120_000,
      params: {
        APP: r.app,
        ROOT: r.dir,
        MARKER_FILE: DATA_VOLUME_MARKER_FILE,
        DIR: STORAGE_EDGE_DIR,
        PROJECT: STORAGE_EDGE_PROJECT,
        NETWORK: STORAGE_EDGE_NETWORK,
        DROP_IN: STORAGE_DROP_IN,
        KEYS_FILE: STORAGE_KEYS_FILE,
        KEYS_DIR: keysDir,
        SFTP_USER: STORAGE_SFTP_USER,
        GROUP: STORAGE_GROUP,
        OWNER_FILE: STORAGE_OWNER_FILE,
        DELETE_DATA: r.deleteData ? "1" : "0",
      },
      verify: [
        '  [ ! -d "$DIR" ]',
        '  [ ! -f "$DROP_IN" ]',
        '  [ ! -f "$KEYS_FILE" ]',
        '  [ ! -f "$OWNER_FILE" ]',
        '  ! getent passwd "$SFTP_USER" >/dev/null 2>&1',
        '  if [ "$DELETE_DATA" = "1" ] && [ -n "$APP" ]; then [ ! -d "$ROOT/$APP" ]; fi',
      ].join("\n"),
      apply: script,
    });
  }
  const p: StorageParams = params(step, StorageParamsSchema);
  const files = addonFiles(step, STORAGE_FILE_RULES);
  const appDir = `${p.root}/${p.app}`;
  const base: ScriptParams = {
    APP: p.app,
    ROOT: p.root,
    APP_DIR: appDir,
    MARKER: dataVolumeMarker(p.app, p.server),
    MARKER_FILE: `${p.root}/${DATA_VOLUME_MARKER_FILE}`,
    OWNER_FILE: STORAGE_OWNER_FILE,
    GROUP: STORAGE_GROUP,
    GID: p.gid,
    DIR: STORAGE_EDGE_DIR,
    PROJECT: STORAGE_EDGE_PROJECT,
    SITE: p.hostname,
    MANIFEST: files.map(([path, content]) => `${path}:${sha256Hex(content)}`).join(" "),
  };
  const edgeParams = {
    FILES: files.map(([path, content]) => `${path}:${base64(content)}`).join(" "),
  };
  const edgeOk = (check: string) => `  dir_as "$DIR" root:root:755 && ${check} || return 1
  sums_ok && all_running && caddy_answers`;
  const common = {
    name: "storage",
    failed: "The storage server's SFTP login and storage edge are not set up as planned.",
    doing: "setting up the storage server",
    timeoutMs: 15 * MINUTE,
  };
  if (p.kind === "s3") {
    const s3 = { ...base, NETWORK: STORAGE_EDGE_NETWORK };
    const apply = `${storagePrecheck(false)}
make_dir "$APP_DIR" root:root 0755
make_dir "$APP_DIR/garage" root:root 0700
${storageEdge(false)}`;
    return {
      ...scripts({
        ...common,
        params: s3,
        helpers: STORAGE_HELPERS,
        verify: `  marker_ok && [ "$(owner_text)" = "$APP" ] && [ "$(group_gid)" = "$GID" ] || return 1
  dir_as "$APP_DIR" root:root:755 && dir_as "$APP_DIR/garage" root:root:700 || return 1
${edgeOk('docker network inspect "$NETWORK" >/dev/null 2>&1')}`,
        apply,
      }),
      // Only the apply writes the files, so only it carries them.
      apply: applyScript("storage", { ...s3, ...edgeParams }, STORAGE_HELPERS, apply),
    };
  }
  const dropIn = p.dropIn;
  const sftp = {
    ...base,
    USER_NAME: STORAGE_SFTP_USER,
    NOLOGIN: "/usr/sbin/nologin",
    DEPLOY: "deploy",
    KEYS_DIR: STORAGE_KEYS_FILE.slice(0, STORAGE_KEYS_FILE.lastIndexOf("/")),
    KEYS_FILE: STORAGE_KEYS_FILE,
    KEY_LINE: p.keyLine,
    PREVIOUS_KEY_LINE: p.previousKeyLine ?? "",
    DROPIN: STORAGE_DROP_IN,
    DROPIN_B64: base64(dropIn),
    DROPIN_SHA256: sha256Hex(dropIn),
  };
  const helpers = `${STORAGE_HELPERS}\n${SFTP_HELPERS}`;
  return scripts({
    ...common,
    params: sftp,
    helpers,
    verify: `  marker_ok && [ "$(owner_text)" = "$APP" ] && [ "$(group_gid)" = "$GID" ] || return 1
  user_ok && dir_as "$APP_DIR" root:root:755 && dir_as "$APP_DIR/files" "$USER_NAME:$GROUP:750" || return 1
  keys_ok && dropin_ok && effective_ok || return 1
  ${SSHD_UNDO_TIMER} || return 1
${edgeOk(`dir_as "$DIR/${STORAGE_KEYS_FOLDER}" "$DEPLOY:$(id -gn "$DEPLOY" 2>/dev/null):700"`)}`,
    preApply: applyScript(
      "storage.setup",
      sftp,
      helpers,
      `${storagePrecheck(true)}
if ! getent passwd "$USER_NAME" >/dev/null 2>&1; then
  useradd --system --gid "$GROUP" --no-create-home --home-dir / --shell "$NOLOGIN" --password '*' "$USER_NAME"
fi
# '*' is no usable password, and sshd does not count it as locked: the key works without PAM too.
user_ok || usermod --gid "$GROUP" --home / --shell "$NOLOGIN" --password '*' "$USER_NAME"
user_ok || fail "The user $USER_NAME is not in the group $GROUP with home / and no shell or password, after OpsCrew set it so."
# The chroot is root's and nobody else may write to it (sshd's rule); the app's files are below it.
make_dir "$APP_DIR" root:root 0755
make_dir "$APP_DIR/files" "$USER_NAME:$GROUP" 0750
# Outside the chroot, and readable by the user: sshd opens it as the user.
make_dir "$KEYS_DIR" root:root 0755
if [ -n "$PREVIOUS_KEY_LINE" ]; then printf '%s\\n%s\\n' "$KEY_LINE" "$PREVIOUS_KEY_LINE"; else printf '%s\\n' "$KEY_LINE"; fi | write_file "$KEYS_FILE" 0644`,
    ),
    apply: `install -d -m 0755 /etc/ssh/sshd_config.d
printf '%s' "$DROPIN_B64" | base64 -d | write_file "$DROPIN" 0644
[ -d /run/sshd ] || install -d -m 0755 /run/sshd
if ! sshd -t >/dev/null 2>&1; then
  sh ${DEAD_MAN_DIR}/sshd.undo.sh >/dev/null 2>&1 || true
  fail 'The SSH settings of the SFTP login did not pass sshd -t, so OpsCrew put the previous ones back.' 4
fi
if ! effective_ok; then
  sh ${DEAD_MAN_DIR}/sshd.undo.sh >/dev/null 2>&1 || true
  fail "Another SSH setting takes precedence over $DROPIN for the user $USER_NAME (a file in /etc/ssh/sshd_config.d that is read first, or a Match block), so OpsCrew put the previous settings back." 4
fi
${SSHD_RELOAD}`,
    deadMan: { step: "sshd", capture: STORAGE_SSHD_CAPTURE, params: {} },
    postApply: applyScript("storage.edge", { ...sftp, ...edgeParams }, helpers, storageEdge(true)),
  });
}

const StorageRemoveParamsSchema = z.strictObject({
  remove: z.literal(true),
  app: AppNameSchema,
  dir: StorageRootSchema,
  deleteData: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// docker-daemon: OpsCrew's /etc/docker/daemon.json, only where there is none

function dockerDaemonScripts(purpose: HostPlan["purpose"]): StepScripts {
  const sp = {
    DAEMON_JSON: DOCKER_DAEMON_JSON_PATH,
    CONTENT_B64: base64(DOCKER_DAEMON_JSON),
    CONTENT_SHA256: sha256Hex(DOCKER_DAEMON_JSON),
  };
  const helpers = `ours() { [ -f "$DAEMON_JSON" ] && [ "$(sha256sum "$DAEMON_JSON" | cut -d ' ' -f 1)" = "$CONTENT_SHA256" ]; }`;
  if (purpose === "undo") {
    return scripts({
      name: "docker-daemon.undo",
      params: sp,
      helpers,
      verify: "  ! ours",
      apply: `# Only the file exactly as OpsCrew wrote it goes; a file the user changed stays.
if ours; then
  rm -f "$DAEMON_JSON"
  systemctl reload docker >/dev/null 2>&1 || true
fi`,
      failed: "OpsCrew's daemon.json is still there.",
      doing: "removing OpsCrew's Docker daemon settings",
      timeoutMs: 2 * MINUTE,
    });
  }
  // The user's own settings count as in place and are never overwritten: their daemon.json,
  // the same options given as dockerd flags (Docker refuses to start when a flag and daemon.json
  // set the same option), or an active Swarm (which does not allow live-restore).
  return scripts({
    name: "docker-daemon",
    params: sp,
    helpers: `${helpers}
own_settings() {
  if systemctl show -p ExecStart docker 2>/dev/null | grep -Eq -- '--(log-driver|log-opt|live-restore|no-new-privileges)'; then return 0; fi
  if systemctl is-active --quiet docker && [ "$(docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null)" = active ]; then return 0; fi
  return 1
}
busy() { systemctl is-active --quiet docker && [ -n "$(docker ps -q 2>/dev/null)" ]; }`,
    verify: `  [ -f "$DAEMON_JSON" ] || own_settings`,
    snapshot: `if [ -e "$DAEMON_JSON" ]; then echo prev.file=present; else echo prev.file=absent; fi`,
    apply: `if [ -e "$DAEMON_JSON" ] || own_settings; then exit 0; fi
install -d -m 0755 /etc/docker
tmp=$(mktemp /etc/docker/.daemon.XXXXXX)
printf '%s' "$CONTENT_B64" | base64 -d > "$tmp"
chmod 0644 "$tmp"
if command -v dockerd >/dev/null 2>&1 && ! dockerd --validate --config-file "$tmp" >/dev/null 2>&1; then
  rm -f "$tmp"
  fail 'Docker rejected the daemon settings, so OpsCrew left Docker as it was.'
fi
# Docker really uses the file once live-restore (one of OpsCrew's settings) shows up in docker info.
applied() { [ "$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null)" = true ]; }
if busy; then
  # Running containers keep running: reload now; the rest applies at Docker's next restart.
  mv -f "$tmp" "$DAEMON_JSON"
  if ! systemctl reload docker || ! applied; then
    rm -f "$DAEMON_JSON"
    systemctl reload docker >/dev/null 2>&1 || true
    fail 'Docker did not take the new settings, so OpsCrew removed them again; Docker runs as before.'
  fi
else
  mv -f "$tmp" "$DAEMON_JSON"
  if ! systemctl restart docker || ! applied; then
    rm -f "$DAEMON_JSON"
    systemctl reset-failed docker >/dev/null 2>&1 || true
    systemctl restart docker >/dev/null 2>&1 || true
    fail 'Docker did not start with the new settings, so OpsCrew removed them again and restarted Docker as before.'
  fi
fi`,
    failed: "/etc/docker/daemon.json is missing.",
    doing: "writing Docker's daemon settings",
    timeoutMs: 5 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// fail2ban: a jail for SSH on every real sshd port

function fail2banScripts(purpose: HostPlan["purpose"], step: HostStep): StepScripts {
  if (purpose === "undo") {
    const p = params(step, PackageUndoParams);
    return scripts({
      name: "fail2ban.undo",
      params: {
        JAIL: FAIL2BAN_JAIL_PATH,
        REMOVE_PACKAGE: p.removePackage,
        DISABLE_SERVICE: p.disableService,
      },
      verify: `  [ ! -e "$JAIL" ] || return 1
  if [ "$REMOVE_PACKAGE" = true ]; then ! is_installed fail2ban || return 1; fi
  if [ "$DISABLE_SERVICE" = true ]; then ! systemctl is-active --quiet fail2ban || return 1; fi`,
      apply: `rm -f "$JAIL"
if [ "$REMOVE_PACKAGE" = true ]; then
  if is_installed fail2ban; then apt_get remove fail2ban; fi
elif [ "$DISABLE_SERVICE" = true ]; then
  systemctl disable --now fail2ban >/dev/null 2>&1 || true
else
  systemctl try-reload-or-restart fail2ban >/dev/null 2>&1 || true
fi`,
      failed: "OpsCrew's fail2ban jail is still there.",
      doing: "removing OpsCrew's fail2ban jail",
      timeoutMs: 10 * MINUTE,
    });
  }
  const p = params(step, z.object({ sshPorts: PortsSchema, install: z.boolean() }));
  const jail = fail2banJail(p.sshPorts.split(" ").map(Number));
  return scripts({
    name: "fail2ban",
    params: { JAIL: FAIL2BAN_JAIL_PATH, JAIL_B64: base64(jail), JAIL_SHA256: sha256Hex(jail) },
    verify: `  systemctl is-active --quiet fail2ban || return 1
  [ -f "$JAIL" ] && [ "$(sha256sum "$JAIL" | cut -d ' ' -f 1)" = "$JAIL_SHA256" ] || return 1
  fail2ban-client status sshd >/dev/null 2>&1 || return 1`,
    snapshot: `if is_installed fail2ban; then echo prev.installed=true; else echo prev.installed=false; fi
if systemctl is-active --quiet fail2ban; then echo prev.active=true; else echo prev.active=false; fi
if [ -e "$JAIL" ]; then echo prev.jail=present; else echo prev.jail=absent; fi`,
    apply: `if ! is_installed fail2ban || ! is_installed python3-systemd; then
  apt_get update
  apt_get install fail2ban python3-systemd
fi
install -d -m 0755 /etc/fail2ban/jail.d
printf '%s' "$JAIL_B64" | base64 -d | write_file "$JAIL" 0644
systemctl enable fail2ban >/dev/null 2>&1 || true
systemctl restart fail2ban
i=0
until fail2ban-client status sshd >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 15 ]; then fail 'fail2ban did not start its SSH jail; run "sudo fail2ban-client -t" on the server to see why.'; fi
  sleep 2
done`,
    failed: "fail2ban is not guarding SSH.",
    doing: "setting up fail2ban",
    timeoutMs: 10 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// Removing a Compose project (the app at teardown, the add-ons)

/**
 * `remove_project <project> <compose file> <project dir> <delete data true|false>`: through the
 * project's own compose file when it is there (never a compose file from the login's working
 * directory), then whatever still carries the project's label: containers, networks and, only
 * when deleting data, volumes. `project_gone <project> <volumes too>` checks the result.
 */
const PROJECT_HELPERS = `label_ids() {
  docker "$1" ls -q --filter "label=com.docker.compose.project=$2" 2>/dev/null || true
}
remove_project() {
  if ! command -v docker >/dev/null 2>&1; then return 0; fi
  if ! systemctl is-active --quiet docker; then
    systemctl start docker >/dev/null 2>&1 || fail 'Docker is not running, so OpsCrew cannot remove the containers. Start Docker, then try again.'
  fi
  if [ -f "$2" ]; then
    if [ "$4" = true ]; then
      docker compose -p "$1" --project-directory "$3" -f "$2" down --remove-orphans --volumes >/dev/null 2>&1 || true
    else
      docker compose -p "$1" --project-directory "$3" -f "$2" down --remove-orphans >/dev/null 2>&1 || true
    fi
  fi
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$1" 2>/dev/null) || ids=''
  # shellcheck disable=SC2086 # ids are one word each.
  if [ -n "$ids" ]; then docker rm -f $ids >/dev/null; fi
  nets=$(label_ids network "$1")
  # shellcheck disable=SC2086
  if [ -n "$nets" ]; then docker network rm $nets >/dev/null 2>&1 || true; fi
  if [ "$4" = true ]; then
    vols=$(label_ids volume "$1")
    # shellcheck disable=SC2086
    if [ -n "$vols" ]; then docker volume rm $vols >/dev/null; fi
  fi
  return 0
}
project_gone() {
  if ! command -v docker >/dev/null 2>&1; then return 0; fi
  systemctl is-active --quiet docker || return 1
  [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$1" 2>/dev/null)" ] || return 1
  if [ "$2" = true ]; then [ -z "$(label_ids volume "$1")" ] || return 1; fi
  return 0
}`;

// ---------------------------------------------------------------------------------------------
// runtime-dirs (the shared folders) and app-dirs (the app's own folders)

/** Creates `dirs` for the deploy user (0750). */
function dirsScripts(name: string, dirs: readonly string[], snapshot?: string): StepScripts {
  return scripts({
    name,
    params: { USER_NAME: "deploy", DIRS: dirs.join(" ") },
    verify: `  for d in $DIRS; do
    [ -d "$d" ] && [ ! -L "$d" ] || return 1
    [ "$(stat -c '%U:%G:%a' "$d")" = "$USER_NAME:$USER_NAME:750" ] || return 1
  done`,
    ...(snapshot !== undefined ? { snapshot } : {}),
    apply: `for d in $DIRS; do
  if [ -L "$d" ]; then fail "$d is a symbolic link; OpsCrew does not follow it."; fi
  install -d -m 0750 -o "$USER_NAME" -g "$USER_NAME" "$d"
  chown "$USER_NAME:$USER_NAME" "$d"
  chmod 0750 "$d"
done`,
    failed: `${dirs.join(" and ")} are not set up for deploy.`,
    doing: `creating ${dirs.join(" and ")}`,
    timeoutMs: 2 * MINUTE,
  });
}

function appDirsScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose === "setup") {
    const dirs = appDirs(params(step, z.object({ app: AppNameSchema })).app);
    return dirsScripts("app-dirs", [dirs.app, dirs.data]);
  }
  if (plan.purpose !== "teardown") throw invalid(step, "purpose");
  const p = params(
    step,
    z.object({
      app: AppNameSchema,
      deleteData: z.boolean(),
      runAs: RunAsSchema.optional(),
      image: z.string().regex(PINNED_IMAGE_RE).optional(),
    }),
  );
  const dirs = appDirs(p.app);
  // As the login (a second app on a server OpsCrew created): the login's own crontab, and the
  // data folder, whose files belong to the app's containers' users, removed as a drill removes its
  // copy: in a container of the pinned image that Docker runs as root with no network, which the
  // deploy user can already do through the docker group. The folder is built only from the app's
  // name.
  const login = p.runAs === "login";
  if (login !== (p.image !== undefined)) throw invalid(step, "image");
  const loginForm: { params: ScriptParams; schedule: string; drop: string; data: string } = {
    params: login
      ? {
          DATA_ROOT: dirs.data.slice(0, dirs.data.lastIndexOf("/")),
          DATA_NAME: p.app,
          IMAGE: p.image ?? "",
        }
      : {},
    schedule: login
      ? `# The deploy user's crontab: the login's own.
read_schedule() {
  tab=''
  read_tab
}`
      : `# The deploy user's crontab, read as root; a server without the deploy user has none.
read_schedule() {
  tab=''
  if getent passwd deploy >/dev/null; then read_tab -u deploy; fi
}`,
    drop: login ? "drop_cron" : "drop_cron -u deploy",
    data: login
      ? `if [ "$DELETE_DATA" = true ] && [ -d "$DATA_DIR" ]; then
  docker run --rm --network none --user 0:0 --entrypoint rm -v "$DATA_ROOT:/d" "$IMAGE" -rf "/d/$DATA_NAME" >/dev/null 2>&1 || fail "OpsCrew could not remove $DATA_DIR completely."
fi`
      : `if [ "$DELETE_DATA" = true ]; then remove_dir "$DATA_DIR"; fi`,
  };
  return scripts({
    name: "app-dirs.teardown",
    params: {
      APP: p.app,
      DELETE_DATA: p.deleteData,
      RUN_AS_LOGIN: login,
      APP_DIR: dirs.app,
      APP_COMPOSE: `${dirs.app}/compose.yaml`,
      // OpsCrew's agent's token file and the deploy's progress lines (feature 040).
      AGENT_ENV: `${dirs.app}/agent.env`,
      PROGRESS: `${dirs.app}/.deploy-progress`,
      DATA_DIR: dirs.data,
      SITE: runtimeFilePath(p.app, "site"),
      NGINX_SITE: `${EDGE_DIR}/sites/${p.app}.conf`,
      // OpenLiteSpeed's site is three files, plus any per-admin-page vhconf files (L6).
      OLS_SITE: `${EDGE_DIR}/sites/${p.app}.vhconf`,
      OLS_VHOST: `${EDGE_DIR}/sites/${p.app}.vhost`,
      OLS_MAP: `${EDGE_DIR}/sites/${p.app}.map`,
      EDGE_SITES_DIR: `${EDGE_DIR}/sites`,
      ADDITIONS: `${EDGE_DIR}/sites/${p.app}.additions`,
      // The page `opscrew maintenance on` left: an app installed again under this name is open.
      CLOSED_PAGE: `${EDGE_DIR}/sites/${p.app}.closed`,
      TLS_DIR: `${EDGE_DIR}/tls/${p.app}`,
      EDGE_COMPOSE: `${EDGE_DIR}/compose.yaml`,
      EDGE_PROJECT,
      // The app's line of scheduled snapshots, by its tag at the end (letters, digits, dashes and
      // `#` mean themselves in an extended pattern).
      CRON_RE: `${snapshotScheduleTag(p.app)}$`,
      // The app's data in its folder (D17, #433): its snapshots and a game agent's data and log.
      KEPT: [SNAPSHOTS_NAME, ...GAME_DATA_ENTRIES].join(" "),
      // Encryption-at-rest paths (Finding 8: own-server destroy --delete-data closes and removes
      // the LUKS2 container, artifacts, and unlock-key line when present).
      CRYPT_CONFIG: cryptConfigPath(p.app),
      CRYPT_MOUNT: cryptMountPoint(p.app),
      CRYPT_FILE: cryptFilePath(p.app),
      CRYPT_MAPPER: cryptMapperName(p.app),
      CRYPT_UNIT: cryptUnitName(p.app),
      CRYPT_UNIT_PATH: cryptUnitPath(p.app),
      CRYPT_SUDOERS: cryptSudoersPath(p.app),
      CRYPT_TMPFILES: CRYPT_TMPFILES_PATH,
      CRYPT_UNLOCKED: cryptUnlockedMarker(p.app),
      CRYPT_LOCK: cryptLockPath(p.app),
      ...loginForm.params,
    },
    helpers: `${PROJECT_HELPERS}
${CRON_HELPERS}
${loginForm.schedule}
remove_dir() {
  if [ -d "$1" ]; then
    find "$1" -xdev -mindepth 1 -delete
    rmdir "$1" || fail "OpsCrew could not remove $1 completely."
  fi
}
edge() { docker compose -p "$EDGE_PROJECT" -f "$EDGE_COMPOSE" "$@"; }
# The app's snapshots (D17) and a game agent's world, backups, config recovery copies and action
# log are data: without DELETE_DATA each of them that is a folder or a file (never a symbolic link,
# which goes) stays in the app's folder. Their names, one per line.
kept_entries() {
  if [ "$DELETE_DATA" = true ]; then return 0; fi
  for k in $KEPT; do
    if { [ -d "$APP_DIR/$k" ] || [ -f "$APP_DIR/$k" ]; } && [ ! -L "$APP_DIR/$k" ]; then echo "$k"; fi
  done
}
app_dir_gone() {
  kept=$(kept_entries)
  if [ -z "$kept" ]; then [ ! -e "$APP_DIR" ]; return; fi
  [ "$(ls -A "$APP_DIR" | LC_ALL=C sort)" = "$(echo "$kept" | LC_ALL=C sort)" ]
}
# Everything in the app's folder but what kept_entries names, and what is in those folders.
clear_app_dir() {
  set --
  for k in $(kept_entries); do set -- "$@" ! -path "$APP_DIR/$k" ! -path "$APP_DIR/$k/*"; done
  find "$APP_DIR" -xdev -mindepth 1 "$@" -delete
}`,
    verify: `  project_gone "$APP" "$DELETE_DATA" || return 1
  app_dir_gone || return 1
  for f in "$SITE" "$NGINX_SITE" "$OLS_SITE" "$OLS_VHOST" "$OLS_MAP" "$ADDITIONS" "$CLOSED_PAGE" "$TLS_DIR"; do
    [ ! -e "$f" ] && [ ! -L "$f" ] || return 1
  done
  for f in "$EDGE_SITES_DIR/$APP"_admin_*.vhconf; do
    [ ! -e "$f" ] && [ ! -L "$f" ] || return 1
  done
  if [ "$DELETE_DATA" = true ] && [ -e "$DATA_DIR" ]; then return 1; fi
  if [ "$DELETE_DATA" = true ] && { [ -f "$CRYPT_CONFIG" ] || [ -e "$CRYPT_MOUNT" ] || [ -f "$CRYPT_FILE" ]; }; then return 1; fi
  read_schedule || return 1
  [ "$(cron_count)" = 0 ]`,
    snapshot: `echo "prev.appFiles=$(ls -A "$APP_DIR" 2>/dev/null | wc -l)"
echo "prev.dataFiles=$(ls -A "$DATA_DIR" 2>/dev/null | wc -l)"`,
    apply: `for d in "$APP_DIR" "$DATA_DIR" "$TLS_DIR"; do
  if [ -L "$d" ]; then fail "$d is a symbolic link; OpsCrew does not follow it."; fi
done
# The scheduled snapshots go first, so none starts while the app goes; other apps' lines stay.
read_schedule || fail "OpsCrew could not read the deploy user's crontab, so it did not remove the app's scheduled snapshots."
if [ "$(cron_count)" != 0 ]; then ${loginForm.drop}; fi
remove_project "$APP" "$APP_COMPOSE" "$APP_DIR" "$DELETE_DATA"
# The agent's token goes with its container, before anything else can stop the teardown: the
# dashboard keeps the token valid until it is removed there.
rm -f "$AGENT_ENV" "$PROGRESS"
# The app's site (Caddy's, nginx's or OpenLiteSpeed's), its additions, its origin certificate and
# its kamal-proxy service leave the shared edge, which stays for other apps (remove_project started
# Docker when it was stopped).
reload=''
if [ -e "$SITE" ] || [ -L "$SITE" ]; then rm -f "$SITE"; reload=caddy; fi
if [ -e "$NGINX_SITE" ] || [ -L "$NGINX_SITE" ]; then rm -f "$NGINX_SITE"; reload=nginx; fi
for f in "$OLS_SITE" "$OLS_VHOST" "$OLS_MAP"; do
  if [ -e "$f" ] || [ -L "$f" ]; then rm -f "$f"; reload=openlitespeed; fi
done
for f in "$EDGE_SITES_DIR/$APP"_admin_*.vhconf; do
  if [ -e "$f" ] || [ -L "$f" ]; then rm -f "$f"; reload=openlitespeed; fi
done
rm -f "$ADDITIONS" "$CLOSED_PAGE"
remove_dir "$TLS_DIR"
if [ -f "$EDGE_COMPOSE" ] && command -v docker >/dev/null 2>&1; then
  # A stopped kamal-proxy keeps the app's route on its volume: it runs while the route goes.
  edge up -d kamal-proxy >/dev/null 2>&1 || fail "The shared edge's kamal-proxy did not start, so OpsCrew could not remove the app's route from it."
  # An app that was never deployed has no route there.
  if ! out=$(edge exec -T kamal-proxy kamal-proxy remove "$APP" </dev/null 2>&1); then
    case "$out" in
      *"service not found"*) ;;
      *) fail "kamal-proxy did not remove the app's route." ;;
    esac
  fi
  case "$reload" in
    caddy) edge exec -T caddy ${CADDY_RELOAD} </dev/null >/dev/null 2>&1 || true ;;
    nginx) edge exec -T nginx sh -c 'nginx -t && nginx -s reload' </dev/null >/dev/null 2>&1 || true ;;
    # The edge's own check and graceful restart (OPENLITESPEED_COMMAND in @opscrew/iac-templates).
    openlitespeed) edge exec -T openlitespeed sh /etc/opscrew/reload.sh </dev/null >/dev/null 2>&1 || true ;;
  esac
fi
if [ -n "$(kept_entries)" ]; then
  clear_app_dir
  app_dir_gone || fail "OpsCrew could not remove everything but the app's data from $APP_DIR."
else
  remove_dir "$APP_DIR"
fi
${loginForm.data}
if [ "$DELETE_DATA" = true ] && [ "$RUN_AS_LOGIN" != true ] && { [ -f "$CRYPT_CONFIG" ] || [ -e "$CRYPT_MOUNT" ] || [ -f "$CRYPT_FILE" ]; }; then
  systemctl stop "$CRYPT_UNIT" >/dev/null 2>&1 || true
  if mountpoint -q "$CRYPT_MOUNT" 2>/dev/null; then
    umount "$CRYPT_MOUNT" || fail "OpsCrew could not unmount $CRYPT_MOUNT."
  fi
  if [ -e "/dev/mapper/$CRYPT_MAPPER" ]; then
    cryptsetup close "$CRYPT_MAPPER" || fail "OpsCrew could not close LUKS2 mapper $CRYPT_MAPPER."
  fi
  if [ -f "$CRYPT_FILE" ]; then
    _cloop=$(losetup -j "$CRYPT_FILE" 2>/dev/null | awk -F: 'NR==1{print $1}')
    [ -z "$_cloop" ] || losetup -d "$_cloop" >/dev/null 2>&1 || true
    rm -f "$CRYPT_FILE"
  fi
  rm -f "$CRYPT_CONFIG" "$CRYPT_UNIT_PATH" "$CRYPT_SUDOERS" "$CRYPT_UNLOCKED" "$CRYPT_LOCK"
  _other_crypt=no
  for _d in /srv/apps/*/.crypt; do
    if [ -d "$_d" ]; then _other_crypt=yes; break; fi
  done
  if [ "$_other_crypt" = no ]; then rm -f "$CRYPT_TMPFILES"; fi
${removeMountPoint("CRYPT_MOUNT").replace(/^/gm, "  ")}
  if [ -f /home/deploy/.ssh/authorized_keys ]; then
    _aktmp=$(mktemp /home/deploy/.ssh/.authorized_keys.opscrew.XXXXXX)
    grep -v "opscrew-unlock $APP check" /home/deploy/.ssh/authorized_keys > "$_aktmp" || true
    chmod 0600 "$_aktmp"
    chown deploy:deploy "$_aktmp" 2>/dev/null || true
    mv -f "$_aktmp" /home/deploy/.ssh/authorized_keys
  fi
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
if [ "$DELETE_DATA" = true ] && ! project_gone "$APP" true; then
  fail 'Some Docker volumes of the app could not be removed.'
fi`,
    failed: "Some of the app's containers, volumes or files are still on the server.",
    doing: "removing the app's containers and files",
    timeoutMs: 10 * MINUTE,
  });
}

function runtimeScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose === "undo") {
    const p = params(
      step,
      z.object({
        dirs: z.string().regex(/^\/srv\/(edge|apps|data)( \/srv\/(edge|apps|data)){0,2}$/),
      }),
    );
    const verify = `  for d in $DIRS; do
    if [ -d "$d" ] && [ ! -L "$d" ] && [ -z "$(ls -A "$d")" ]; then return 1; fi
  done
  return 0`;
    return scripts({
      name: "runtime-dirs.undo",
      params: { DIRS: p.dirs },
      verify,
      apply: `for d in $DIRS; do
  # Only empty directories go; anything with files in it (kept app data) stays.
  if [ -d "$d" ] && [ ! -L "$d" ] && [ -z "$(ls -A "$d")" ]; then rmdir "$d"; fi
done`,
      failed: "An empty runtime directory is still there.",
      doing: "removing the empty runtime directories",
      timeoutMs: 2 * MINUTE,
    });
  }
  return dirsScripts(
    "runtime-dirs",
    SHARED_DIRS,
    `for d in $DIRS; do
  key=$(basename "$d")
  if [ -e "$d" ]; then echo "prev.$key=present"; else echo "prev.$key=absent"; fi
done`,
  );
}

// ---------------------------------------------------------------------------------------------
// app-record: the app's record in /etc/opscrew/apps (the apply lists it in the host record)

/**
 * What a second app's record says besides an own-server app's (030): the first app, whose server
 * it is (`shares`), the project's repository and, during a rotation, its old deploy key.
 */
export interface SecondAppRecord {
  shares: string;
  repository: string;
  /** During a rotation, the old deploy key still authorized beside the new one. */
  previousDeployKey?: string | undefined;
}

/** `second`'s fields as a record holds them; none for an app on a server the user owns. */
function secondAppFields(second: SecondAppRecord | undefined): Partial<AppRecord> {
  return second === undefined
    ? {}
    : {
        shares: { app: second.shares },
        repository: second.repository,
        ...(second.previousDeployKey === undefined
          ? {}
          : { previousDeployKey: second.previousDeployKey }),
      };
}

/** The record of an app set up on the server, as the `app-record` step writes it. */
export function appRecord(input: {
  app: string;
  projectId: string;
  access: AccessMode;
  hostnames: readonly string[];
  services: readonly string[];
  memoryMb: number;
  deployKey: string;
  home?: HomeMode | undefined;
  second?: SecondAppRecord | undefined;
  publicPorts?: readonly string[] | undefined;
  mailServer?: true | undefined;
  releasedByUser?: true | undefined;
  /** A native game's LinuxGSM ports that aren't public; absent when none. */
  loopbackPorts?: readonly string[] | undefined;
  /** `false` for an app that serves no web; absent for one that does (its record is unchanged). */
  web?: false | undefined;
}): AppRecord {
  const publicPorts = [...new Set(input.publicPorts ?? [])].sort();
  const loopbackPorts = [...new Set(input.loopbackPorts ?? [])].sort();
  return {
    schemaVersion: 1,
    app: input.app,
    projectId: input.projectId,
    state: "active",
    access: input.access,
    hostnames: [...new Set(input.hostnames)].sort(),
    folders: appDirs(input.app),
    composeProject: input.app,
    services: [...new Set(input.services)].sort(),
    memoryMb: input.memoryMb,
    deployKey: input.deployKey,
    ...(input.home === undefined ? {} : { home: { ipv4: input.home.ipv4 } }),
    ...secondAppFields(input.second),
    ...(publicPorts.length > 0 ? { publicPorts } : {}),
    ...(input.mailServer === true ? { mailServer: true } : {}),
    ...(input.releasedByUser === true ? { releasedByUser: true } : {}),
    ...(loopbackPorts.length > 0 ? { loopbackPorts } : {}),
    ...(input.web === false ? { web: false as const } : {}),
  };
}

/**
 * The record of an app removed with its data kept: its name stays its project's (a second app's
 * still names the first app and its repository, so the first app's commands still see it).
 */
export function dataKeptRecord(
  app: string,
  projectId: string,
  second?: SecondAppRecord,
): AppRecord {
  return {
    schemaVersion: 1,
    app,
    projectId,
    state: "data-kept",
    access: null,
    hostnames: [],
    folders: appDirs(app),
    composeProject: app,
    services: [],
    memoryMb: 0,
    deployKey: "",
    ...secondAppFields(second),
  };
}

/** A second app's `shares` and `repository` step parameters, both or neither. */
const SecondAppParams = z
  .object({
    shares: AppNameSchema.optional(),
    repository: RepositoryUrlSchema.optional(),
    previousDeployKey: PublicKeySchema.optional(),
  })
  .refine((p) => (p.shares === undefined) === (p.repository === undefined), {
    message: "must name both the first app and the repository",
  })
  .refine((p) => p.previousDeployKey === undefined || p.shares !== undefined, {
    message: "is a second app's only",
  });

/** `p`'s second-app fields, or undefined for an app on a server the user owns. */
function secondOf(p: z.infer<typeof SecondAppParams>): SecondAppRecord | undefined {
  return p.shares === undefined || p.repository === undefined
    ? undefined
    : { shares: p.shares, repository: p.repository, previousDeployKey: p.previousDeployKey };
}

const AppRecordParams = z
  .object({
    app: AppNameSchema.refine((app) => app !== EDGE_PROJECT, {
      message: "is OpsCrew's own",
    }),
    projectId: ProjectIdSchema,
    access: AccessModeSchema,
    hostnames: words(HostnameSchema),
    services: words(ServiceNameSchema),
    memoryMb: z.number().int().positive(),
    deployKey: PublicKeySchema,
    ownProject: z.boolean(),
    /** A home app's `home.ipv4`; absent for an app that is not at home. */
    homeIpv4: z.boolean().optional(),
    /** Plan-declared extra public ports (`<port>/<tcp|udp>`, feature 067); absent when none. */
    publicPorts: words(ServerFirewallPublicPortSchema).optional(),
    /** The app is a mail server, alone on its server; absent for every other app. */
    mailServer: z.literal(true).optional(),
    /** Its user releases the app, which is then alone on its server; absent for every other app. */
    releasedByUser: z.literal(true).optional(),
    /** A native game's LinuxGSM ports that aren't public (feature 094); absent when none. */
    loopbackPorts: words(ServerFirewallPublicPortSchema).optional(),
    /** `false`: the app serves no web (feature 094); absent: it does. */
    web: z.literal(false).optional(),
  })
  .and(SecondAppParams);

/** Refuses to touch `$RECORD_FILE` when it names another project than `$PROJECT_ID`. */
const PROJECT_CHECK_LINES = `if [ -f "$RECORD_FILE" ] && ! grep -qF "\\"projectId\\":\\"$PROJECT_ID\\"" "$RECORD_FILE"; then
  fail "Another project's OpsCrew app named $APP is already on this server."
fi`;

/** Shell lines that write `$RECORD` to `$RECORD_FILE` (root only). */
function writeRecordLines(): string {
  return `install -d -m 0700 ${OPSCREW_DIR} ${APP_RECORDS_DIR}
printf '%s\\n' "$RECORD" | write_file "$RECORD_FILE" 0600`;
}

function appRecordScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose === "undo") {
    return scripts({
      name: "app-record.undo",
      params: { OPSCREW_DIR, APP_RECORDS_DIR, READY_FLAG },
      verify: `  [ ! -e "$OPSCREW_DIR" ] && [ ! -e "$READY_FLAG" ]`,
      apply: `if grep -qs '"state":"active"' "$APP_RECORDS_DIR"/*.json; then
  fail 'An OpsCrew app is still on this server; remove it first.'
fi
rm -f "$READY_FLAG"
rm -rf "$OPSCREW_DIR" "$(dirname '${APT_LOG}')"`,
      failed: `${OPSCREW_DIR} is still there.`,
      doing: "removing OpsCrew's records",
      timeoutMs: MINUTE,
    });
  }
  if (plan.purpose === "teardown") {
    const p = params(
      step,
      z
        .object({ app: AppNameSchema, keepData: z.boolean(), projectId: ProjectIdSchema })
        .and(SecondAppParams),
    );
    const own = {
      APP: p.app,
      PROJECT_ID: p.projectId,
      RECORD_FILE: `${APP_RECORDS_DIR}/${p.app}.json`,
    };
    if (p.keepData) {
      const kept = dataKeptRecord(p.app, p.projectId, secondOf(p));
      return scripts({
        name: "app-record.keep",
        params: { ...own, RECORD: JSON.stringify(kept) },
        verify: `  [ -f "$RECORD_FILE" ] && [ "$(cat "$RECORD_FILE")" = "$RECORD" ]`,
        apply: `${PROJECT_CHECK_LINES}\n${writeRecordLines()}`,
        failed: "The record of the kept data was not written.",
        doing: "recording the app's kept data",
        timeoutMs: MINUTE,
      });
    }
    return scripts({
      name: "app-record.teardown",
      params: own,
      verify: `  [ ! -e "$RECORD_FILE" ]`,
      apply: `${PROJECT_CHECK_LINES}\nrm -f "$RECORD_FILE"`,
      failed: "The app's record is still there.",
      doing: "removing the app's record",
      timeoutMs: MINUTE,
    });
  }
  const p = params(step, AppRecordParams);
  const second = secondOf(p);
  const record = appRecord({
    ...p,
    home: p.homeIpv4 === undefined ? undefined : { ipv4: p.homeIpv4 },
    second,
  });
  // A second app's server is one OpsCrew created: its first boot set the "setup finished" flag.
  const ready =
    second === undefined
      ? {
          verify: ' && [ -f "$READY_FLAG" ]',
          apply: `
# The same "setup finished" flag cloud-init sets on servers OpsCrew creates.
install -d -m 0755 "$(dirname "$READY_FLAG")"
touch "$READY_FLAG"`,
        }
      : { verify: "", apply: "" };
  return scripts({
    name: "app-record",
    params: {
      RECORD_FILE: `${APP_RECORDS_DIR}/${p.app}.json`,
      RECORD: JSON.stringify(record),
      PROJECT_ID: p.projectId,
      ...(second === undefined ? { READY_FLAG } : {}),
      APP: p.app,
      OWN_PROJECT: p.ownProject,
    },
    verify: `  [ -f "$RECORD_FILE" ] && [ "$(cat "$RECORD_FILE")" = "$RECORD" ]${ready.verify}`,
    snapshot: `if [ -e "$RECORD_FILE" ]; then echo prev.record=present; else echo prev.record=absent; fi`,
    apply: `${PROJECT_CHECK_LINES}
# Before the app is recorded: no Compose project of that name that OpsCrew did not deploy (the
# plan checked; this checks again on the server itself).
if [ ! -f "$RECORD_FILE" ] && [ "$OWN_PROJECT" != true ] && command -v docker >/dev/null 2>&1; then
  if ! systemctl is-active --quiet docker; then
    fail 'Docker is installed but not running, so OpsCrew cannot see its containers. Start Docker (sudo systemctl start docker), then plan again.'
  fi
  containers=$(docker ps -aq --filter "label=com.docker.compose.project=$APP") ||
    fail 'OpsCrew could not list the Docker containers on this server, so it does not record the app.'
  volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=$APP") ||
    fail 'OpsCrew could not list the Docker volumes on this server, so it does not record the app.'
  if [ -n "$containers$volumes" ]; then
    fail "Docker already has containers or volumes of a Compose project named $APP that OpsCrew did not deploy, so OpsCrew does not record the app."
  fi
fi
${writeRecordLines()}${ready.apply}`,
    failed: "The app's record was not written.",
    doing: "recording the app on the server",
    timeoutMs: MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// dns-updater: a home app's address updater, a script and two template units (see dns-updater.ts)

const DnsUpdaterParams = z
  .strictObject({
    app: AppNameSchema,
    zoneId: z.string().regex(/^[0-9a-f]{32}$/),
    name: HostnameSchema,
    proxied: z.boolean(),
    ipv4: z.boolean(),
    ipv6: z.boolean(),
    version: z.literal(DNS_UPDATER_VERSION),
    /** The packages the script needs that the server lacks. */
    packages: z.enum(["", "curl", "jq", "curl jq"]),
    /** The SHA-256 of the token on standard input; absent, the server's token file stays. */
    tokenSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .refine((p) => p.ipv4 || p.ipv6, { message: "must keep an A or an AAAA record" });

const DnsUpdaterRemoveParams = z.strictObject({
  remove: z.literal(true),
  /** The instances to remove. */
  apps: words(AppNameSchema),
  /** The script and units go too once no other config is left. */
  shared: z.boolean(),
});

/**
 * `owned <path> '<mode> <owner>'`, `script_version` (line 2 of the script on the server),
 * `shared_ok` (the script and units are this version's, or a newer version's) and `instance_ok`
 * (the app's config, token and timer are as planned).
 */
const DNS_UPDATER_HELPERS = `${FILE_IS}
owned() { [ -e "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%a %U' "$1" 2>/dev/null)" = "$2" ]; }
script_version() {
  if [ -f "$SCRIPT" ]; then sed -n '2s/^# opscrew-dns-updater version \\([0-9][0-9]*\\)$/\\1/p' "$SCRIPT"; fi
}
shared_ok() {
  v=$(script_version)
  [ -n "$v" ] || return 1
  if [ "$v" -gt "$VERSION" ]; then
    [ -f "$SERVICE_UNIT" ] && [ -f "$TIMER_UNIT" ]
    return
  fi
  [ "$v" -eq "$VERSION" ] || return 1
  file_is "$SCRIPT" "$SCRIPT_SHA256" && file_is "$SERVICE_UNIT" "$SERVICE_SHA256" && file_is "$TIMER_UNIT" "$TIMER_SHA256" || return 1
  owned "$SCRIPT" '755 root' && owned "$SERVICE_UNIT" '644 root' && owned "$TIMER_UNIT" '644 root'
}
instance_ok() {
  owned "$CONFIG_DIR" '700 root' || return 1
  file_is "$CONFIG" "$CONFIG_SHA256" && owned "$CONFIG" '600 root' || return 1
  if [ -n "$TOKEN_SHA256" ]; then
    file_is "$TOKEN_FILE" "$TOKEN_SHA256" || return 1
  else
    [ -f "$TOKEN_FILE" ] || return 1
  fi
  owned "$TOKEN_FILE" '600 root' || return 1
  [ "$(systemctl is-enabled "$TIMER" 2>/dev/null)" = enabled ] && systemctl is-active --quiet "$TIMER"
}`;

/** What the verify says for each error code of the state, after "the address updater's first run". */
const DNS_UPDATER_ERRORS = `case "$code" in
  token-refused) why="Cloudflare refused its token (HTTP $http): the token can't change the DNS of $NAME. Give it Zone → DNS → Edit on that zone, set OPSCREW_DNS_UPDATER_TOKEN to it" ;;
  rate-limited) why="Cloudflare limited its requests (HTTP 429). Wait a few minutes" ;;
  cloudflare-unreachable) why="it could not reach Cloudflare. Check the server's internet connection" ;;
  cloudflare-error) why="Cloudflare answered with an error (HTTP $http). Try again, and report it if it stays" ;;
  foreign-record) why="an A or AAAA record without the updater's comment holds $NAME. Remove that record at Cloudflare" ;;
  cname-at-name) why="a CNAME record holds $NAME. Finish the switch of how the app is served with opscrew provision" ;;
  address-unknown) why="it could not read this server's public address. Check the server's outbound HTTPS" ;;
  sources-disagree) why="the two IPv4 sources gave different addresses (a router with two connections can cause it). Wait a few minutes" ;;
  config-invalid) why="its config or its token is not valid" ;;
  *) why="it did not finish a run within 60 seconds. See journalctl -u $SERVICE on the server" ;;
esac`;

function dnsUpdaterScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose !== "setup" || step.params.remove === true) {
    return dnsUpdaterRemoveScripts(plan, step);
  }
  const p = params(step, DnsUpdaterParams);
  if (p.app !== plan.app) throw invalid(step, "app");
  const script = renderDnsUpdaterScript();
  const config = dnsUpdaterConfigText(dnsUpdaterConfig(p.app, p));
  const files = {
    APP: p.app,
    NAME: p.name,
    VERSION: DNS_UPDATER_VERSION,
    OPSCREW_DIR,
    SCRIPT: DNS_UPDATER_SCRIPT,
    SERVICE_UNIT: DNS_UPDATER_SERVICE_UNIT,
    TIMER_UNIT: DNS_UPDATER_TIMER_UNIT,
    CONFIG_DIR: DNS_UPDATER_CONFIG_DIR,
    CONFIG: `${DNS_UPDATER_CONFIG_DIR}/${p.app}.json`,
    TOKEN_FILE: `${DNS_UPDATER_CONFIG_DIR}/${p.app}.token`,
    STATE_FILE: `${DNS_UPDATER_STATE_DIR}/${p.app}/state.json`,
    TIMER: dnsUpdaterTimer(p.app),
    SERVICE: dnsUpdaterService(p.app),
    SCRIPT_SHA256: sha256Hex(script),
    SERVICE_SHA256: sha256Hex(DNS_UPDATER_SERVICE_TEXT),
    TIMER_SHA256: sha256Hex(DNS_UPDATER_TIMER_TEXT),
    CONFIG_SHA256: sha256Hex(config),
    TOKEN_SHA256: p.tokenSha256 ?? "",
  };
  const failed = "OpsCrew's address updater is not set up as planned.";
  const spec = scripts({
    name: "dns-updater",
    params: {
      ...files,
      SCRIPT_B64: base64(script),
      SERVICE_B64: base64(DNS_UPDATER_SERVICE_TEXT),
      TIMER_B64: base64(DNS_UPDATER_TIMER_TEXT),
      CONFIG_B64: base64(config),
    },
    helpers: DNS_UPDATER_HELPERS,
    verify: "  shared_ok && instance_ok",
    snapshot: `if [ -e "$SCRIPT" ]; then echo prev.installed=true; else echo prev.installed=false; fi
if [ -e "$CONFIG" ]; then echo prev.instance=true; else echo prev.instance=false; fi`,
    apply: `umask 077
# The token, only when the plan names its hash, read before anything else can read the session's
# stdin. Only builtins and sha256sum's stdin see it; it is checked before it is written.
token=''
if [ -n "$TOKEN_SHA256" ]; then
  IFS= read -r token || true
  case "$token" in *[!!-~]*) token='' ;; esac
  if [ "\${#token}" -lt 40 ] || [ "\${#token}" -gt 255 ]; then
    token=''
    fail 'No valid updater token arrived on standard input, so the address updater was not set up. Nothing was changed.'
  fi
  if [ "$(printf '%s' "$token" | sha256sum | cut -d ' ' -f 1)" != "$TOKEN_SHA256" ]; then
    token=''
    fail 'The updater token that arrived on standard input is not the one the plan names, so it was not written. Nothing was changed.'
  fi
fi
[ -n "$token" ] || [ -f "$TOKEN_FILE" ] || fail "No updater token arrived on standard input, and the server has none for $APP. Set OPSCREW_DNS_UPDATER_TOKEN (the guide's recipe). Nothing was changed."
systemd=$(systemctl --version 2>/dev/null | sed -n '1s/^systemd \\([0-9][0-9]*\\).*$/\\1/p')
if [ -z "$systemd" ] || [ "$systemd" -lt 247 ]; then
  token=''
  fail "The address updater needs systemd 247 or newer (for LoadCredential=), and this server has \${systemd:-an unknown version}. Nothing was changed."
fi
for tool in curl jq ip; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    token=''
    fail "$tool is not installed, so the address updater cannot run. Nothing was changed."
  fi
done
# 1. The shared script and units, when they are missing or older: a newer version stays.
v=$(script_version)
if [ -z "$v" ] || [ "$v" -lt "$VERSION" ] || { [ "$v" -eq "$VERSION" ] && ! shared_ok; }; then
  install -d -m 0755 "$(dirname "$SCRIPT")" "$(dirname "$SERVICE_UNIT")"
  printf '%s' "$SCRIPT_B64" | base64 -d | write_file "$SCRIPT" 0755
  printf '%s' "$SERVICE_B64" | base64 -d | write_file "$SERVICE_UNIT" 0644
  printf '%s' "$TIMER_B64" | base64 -d | write_file "$TIMER_UNIT" 0644
fi
# 2. The config, and the token: root's only, in a root-only folder.
install -d -m 0700 "$OPSCREW_DIR" "$CONFIG_DIR"
chmod 0700 "$CONFIG_DIR"
printf '%s' "$CONFIG_B64" | base64 -d | write_file "$CONFIG" 0600
if [ -n "$token" ]; then
  printf '%s' "$token" | write_file "$TOKEN_FILE" 0600
  token=''
fi
chown root:root "$TOKEN_FILE"
chmod 0600 "$TOKEN_FILE"
# 3. The timer, then a fresh run with this config and token (a run already going restarts). A
# failed run is the state's to tell: the verify reads it.
systemctl daemon-reload
systemctl enable --now --quiet "$TIMER"
systemctl restart "$SERVICE" >/dev/null 2>&1 || true`,
    failed,
    ...(p.packages === ""
      ? {}
      : {
          preApply: applyScript(
            "dns-updater.packages",
            { PACKAGES: p.packages },
            "",
            `apt_get update || fail 'apt-get update failed before OpsCrew changed anything; see ${APT_LOG} on the server.'
# shellcheck disable=SC2086 # the package names the plan checked.
apt_get install --no-install-recommends $PACKAGES || fail "Installing $PACKAGES failed; see ${APT_LOG} on the server."`,
          ),
        }),
    ...(p.tokenSha256 === undefined
      ? {}
      : { secrets: { names: ["dnsUpdaterToken"] as const, required: true } }),
    doing: "setting up the address updater",
    timeoutMs: 5 * MINUTE,
  });
  // The verify also waits up to 60 seconds for a run that succeeded after the config was written.
  const verify = buildScript(
    "dns-updater.verify",
    { ...files, VERIFY_FAILED: failed },
    `${APT_FUNCTIONS}
${DNS_UPDATER_HELPERS}
{ shared_ok && instance_ok; } || fail "$VERIFY_FAILED" 5
since=$(stat -c %Y "$CONFIG")
i=0
while :; do
  at=$(jq -r '.lastSuccess // empty | fromdateiso8601' "$STATE_FILE" 2>/dev/null) || at=''
  if [ -n "$at" ] && [ "$at" -ge "$since" ]; then exit 0; fi
  i=$((i + 1))
  [ "$i" -lt 30 ] || break
  sleep 2
done
code=$(jq -r '.lastError.code // empty' "$STATE_FILE" 2>/dev/null) || code=''
http=$(jq -r '.lastError.http // empty' "$STATE_FILE" 2>/dev/null) || http=''
${DNS_UPDATER_ERRORS}
fail "The address updater's first run failed: $why, then run the command again." 5`,
  );
  return { ...spec, verify };
}

/**
 * The removal of the instances `apps`: each one's timer, config, token and state; with `shared`,
 * the script, the units and the folder once no other config is left. A setup or teardown plan
 * removes only its own app's instance; an undo removes any left behind.
 */
function dnsUpdaterRemoveScripts(plan: HostPlan, step: HostStep): StepScripts {
  const p = params(step, DnsUpdaterRemoveParams);
  if (plan.purpose !== "undo" && p.apps.join(" ") !== plan.app) throw invalid(step, "apps");
  return scripts({
    name: "dns-updater.remove",
    params: {
      APPS: p.apps.join(" "),
      SHARED: p.shared,
      SCRIPT: DNS_UPDATER_SCRIPT,
      SERVICE_UNIT: DNS_UPDATER_SERVICE_UNIT,
      TIMER_UNIT: DNS_UPDATER_TIMER_UNIT,
      CONFIG_DIR: DNS_UPDATER_CONFIG_DIR,
      STATE_DIR: DNS_UPDATER_STATE_DIR,
      PRIVATE_STATE_DIR: DNS_UPDATER_PRIVATE_STATE_DIR,
    },
    helpers: `gone() { [ ! -e "$1" ] && [ ! -L "$1" ]; }
# A config of an app this removal does not name.
others_left() {
  for f in "$CONFIG_DIR"/*.json; do
    [ -e "$f" ] || continue
    a=\${f##*/}
    case " $APPS " in *" \${a%.json} "*) ;; *) return 0 ;; esac
  done
  return 1
}`,
    verify: `  for app in $APPS; do
    gone "$CONFIG_DIR/$app.json" && gone "$CONFIG_DIR/$app.token" || return 1
    gone "$STATE_DIR/$app" && gone "$PRIVATE_STATE_DIR/$app" || return 1
    [ "$(systemctl is-enabled "opscrew-dns-updater@$app.timer" 2>/dev/null)" != enabled ] || return 1
  done
  if [ "$SHARED" = true ] && ! others_left; then
    gone "$SCRIPT" && gone "$SERVICE_UNIT" && gone "$TIMER_UNIT" && gone "$CONFIG_DIR" || return 1
  fi
  return 0`,
    apply: `for app in $APPS; do
  systemctl disable --now --quiet "opscrew-dns-updater@$app.timer" >/dev/null 2>&1 || true
  systemctl stop "opscrew-dns-updater@$app.service" >/dev/null 2>&1 || true
  rm -f "$CONFIG_DIR/$app.json" "$CONFIG_DIR/$app.token"
  rm -rf "$STATE_DIR/$app" "$PRIVATE_STATE_DIR/$app"
done
if [ "$SHARED" = true ] && ! others_left; then
  rm -f "$SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"
  rm -rf "$CONFIG_DIR"
  for d in "$STATE_DIR" "$PRIVATE_STATE_DIR"; do
    if [ -d "$d" ] && [ ! -L "$d" ] && [ -z "$(ls -A "$d")" ]; then rmdir "$d"; fi
  done
fi
systemctl daemon-reload`,
    failed: "OpsCrew's address updater is still on the server.",
    doing: "removing the address updater",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// uptime-report: one environment's server checks, reported to the Cloudflare uptime Worker, a
// script and two template units (see uptime-report.ts)

const UptimeReportRemoveParams = z.strictObject({
  remove: z.literal(true),
  /** The instances to remove. */
  instances: words(z.string().regex(/^[0-9a-f]{16}$/)),
  /** The script and units go too once no other config is left. */
  shared: z.boolean(),
});

/**
 * `owned <path> '<mode> <owner>'`, `script_version` (line 2 of the script on the server),
 * `shared_ok` (the script and units are this version's, or a newer version's) and `instance_ok`
 * (the instance's config, key and timer are as planned).
 */
const UPTIME_REPORT_HELPERS = `${FILE_IS}
owned() { [ -e "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%a %U' "$1" 2>/dev/null)" = "$2" ]; }
script_version() {
  if [ -f "$SCRIPT" ]; then sed -n '2s/^# opscrew-uptime-report version \\([0-9][0-9]*\\)$/\\1/p' "$SCRIPT"; fi
}
shared_ok() {
  v=$(script_version)
  [ -n "$v" ] || return 1
  if [ "$v" -gt "$VERSION" ]; then
    [ -f "$SERVICE_UNIT" ] && [ -f "$TIMER_UNIT" ]
    return
  fi
  [ "$v" -eq "$VERSION" ] || return 1
  file_is "$SCRIPT" "$SCRIPT_SHA256" && file_is "$SERVICE_UNIT" "$SERVICE_SHA256" && file_is "$TIMER_UNIT" "$TIMER_SHA256" || return 1
  owned "$SCRIPT" '755 root' && owned "$SERVICE_UNIT" '644 root' && owned "$TIMER_UNIT" '644 root'
}
instance_ok() {
  owned "$CONFIG_DIR" '700 root' || return 1
  file_is "$CONFIG" "$CONFIG_SHA256" && owned "$CONFIG" '600 root' || return 1
  file_is "$KEY_FILE" "$KEY_SHA256" && owned "$KEY_FILE" '600 root' || return 1
  [ "$(systemctl is-enabled "$TIMER" 2>/dev/null)" = enabled ] && systemctl is-active --quiet "$TIMER"
}`;

function uptimeReportScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose !== "setup" || step.params.remove === true) {
    return uptimeReportRemoveScripts(plan, step);
  }
  const p = params(step, UptimeReportParamsSchema);
  if (p.app !== plan.app) throw invalid(step, "app");
  const script = renderUptimeReportScript();
  const config = uptimeReportConfigText(p.app, p.report);
  const files = {
    VERSION: UPTIME_REPORT_VERSION,
    DEPLOY_USER: UPTIME_REPORT_USER,
    OPSCREW_DIR,
    SCRIPT: UPTIME_REPORT_SCRIPT,
    SERVICE_UNIT: UPTIME_REPORT_SERVICE_UNIT,
    TIMER_UNIT: UPTIME_REPORT_TIMER_UNIT,
    CONFIG_DIR: UPTIME_REPORT_CONFIG_DIR,
    CONFIG: `${UPTIME_REPORT_CONFIG_DIR}/${p.instance}.conf`,
    KEY_FILE: `${UPTIME_REPORT_CONFIG_DIR}/${p.instance}.key`,
    TIMER: uptimeReportTimer(p.instance),
    SERVICE: uptimeReportService(p.instance),
    SCRIPT_SHA256: sha256Hex(script),
    SERVICE_SHA256: sha256Hex(UPTIME_REPORT_SERVICE_TEXT),
    TIMER_SHA256: sha256Hex(UPTIME_REPORT_TIMER_TEXT),
    CONFIG_SHA256: sha256Hex(config),
    KEY_SHA256: p.report.keySha256,
  };
  const failed = "OpsCrew's uptime report is not set up as planned.";
  const spec = scripts({
    name: "uptime-report",
    params: {
      ...files,
      SCRIPT_B64: base64(script),
      SERVICE_B64: base64(UPTIME_REPORT_SERVICE_TEXT),
      TIMER_B64: base64(UPTIME_REPORT_TIMER_TEXT),
      CONFIG_B64: base64(config),
    },
    helpers: UPTIME_REPORT_HELPERS,
    verify: "  shared_ok && instance_ok",
    snapshot: `if [ -e "$SCRIPT" ]; then echo prev.installed=true; else echo prev.installed=false; fi
if [ -e "$CONFIG" ]; then echo prev.instance=true; else echo prev.instance=false; fi`,
    apply: `umask 077
# The key, read before anything else can read the session's stdin. Only builtins and sha256sum's
# stdin see it; it is checked against the plan's SHA-256 before it is written.
key=''
IFS= read -r key || true
case "$key" in *[!0-9a-f]*) key='' ;; esac
if [ "\${#key}" -ne 64 ]; then
  key=''
  fail 'No valid report key arrived on standard input, so the uptime report was not set up. Nothing was changed.'
fi
if [ "$(printf '%s' "$key" | sha256sum | cut -d ' ' -f 1)" != "$KEY_SHA256" ]; then
  key=''
  fail 'The report key that arrived on standard input is not the one the plan names, so it was not written. Nothing was changed.'
fi
systemd=$(systemctl --version 2>/dev/null | sed -n '1s/^systemd \\([0-9][0-9]*\\).*$/\\1/p')
if [ -z "$systemd" ] || [ "$systemd" -lt 247 ]; then
  key=''
  fail "The uptime report needs systemd 247 or newer (for LoadCredential=), and this server has \${systemd:-an unknown version}. Nothing was changed."
fi
if ! id -u "$DEPLOY_USER" >/dev/null 2>&1; then
  key=''
  fail "The uptime report runs as $DEPLOY_USER, and this server has no such user. Nothing was changed."
fi
for tool in curl openssl sha256sum timeout awk; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    key=''
    fail "$tool is not installed, so the uptime report cannot run. Nothing was changed."
  fi
done
# 1. The shared script and units, when they are missing or older: a newer version stays.
v=$(script_version)
if [ -z "$v" ] || [ "$v" -lt "$VERSION" ] || { [ "$v" -eq "$VERSION" ] && ! shared_ok; }; then
  install -d -m 0755 "$(dirname "$SCRIPT")" "$(dirname "$SERVICE_UNIT")"
  printf '%s' "$SCRIPT_B64" | base64 -d | write_file "$SCRIPT" 0755
  printf '%s' "$SERVICE_B64" | base64 -d | write_file "$SERVICE_UNIT" 0644
  printf '%s' "$TIMER_B64" | base64 -d | write_file "$TIMER_UNIT" 0644
fi
# 2. The config and the key: root's only, in a root-only folder.
install -d -m 0700 "$OPSCREW_DIR" "$CONFIG_DIR"
chmod 0700 "$CONFIG_DIR"
printf '%s' "$CONFIG_B64" | base64 -d | write_file "$CONFIG" 0600
printf '%s' "$key" | write_file "$KEY_FILE" 0600
key=''
# 3. The timer: its first run comes right away; the verify runs it once more and reads its line.
systemctl daemon-reload
systemctl enable --now --quiet "$TIMER"`,
    failed,
    ...(p.packages === ""
      ? {}
      : {
          preApply: applyScript(
            "uptime-report.packages",
            { PACKAGES: p.packages },
            "",
            `apt_get update || fail 'apt-get update failed before OpsCrew changed anything; see ${APT_LOG} on the server.'
# shellcheck disable=SC2086 # the package names the plan checked.
apt_get install --no-install-recommends $PACKAGES || fail "Installing $PACKAGES failed; see ${APT_LOG} on the server."`,
          ),
        }),
    secrets: { names: ["uptimeReportKey"] as const, required: true },
    doing: "setting up the uptime report",
    timeoutMs: 5 * MINUTE,
  });
  // The verify runs the service and reads the run's journal line: a report the Worker took, or no
  // change since the last one it took. The Worker answers 502 only once it checked the report and
  // its server, when a webhook refused a message (ntfy.sh does now and then), so the run goes
  // again, twice at most, and then names the webhook.
  const unposted = "*'(HTTP 502), so the next run sends again'";
  const verify = buildScript(
    "uptime-report.verify",
    { ...files, VERIFY_FAILED: failed },
    `${APT_FUNCTIONS}
${UPTIME_REPORT_HELPERS}
{ shared_ok && instance_ok; } || fail "$VERIFY_FAILED" 5
tries=0
while :; do
  since=$(date +%s)
  systemctl start "$SERVICE" >/dev/null 2>&1 || true
  line=$(journalctl -u "$SERVICE" --since "@$since" -o cat --no-pager 2>/dev/null | grep '^uptime report: ' | tail -n 1) || line=''
  case "$line" in ${unposted}) ;; *) break ;; esac
  tries=$((tries + 1))
  [ "$tries" -lt 3 ] || break
  sleep 10
done
case "$line" in
  *'; sent a '*' report' | *'; no change') exit 0 ;;
  '') fail "The uptime report's first run wrote no line to the journal. See journalctl -u $SERVICE on the server, then run the command again." 5 ;;
  ${unposted}) fail "The uptime report's first run reached the Worker, but the Worker could not post its message to the webhook (\${line#uptime report: }). The timer sends it again every 5 minutes. Check the webhook's address (set OPSCREW_CHECK_WEBHOOK to it if it changed), then run the command again." 5 ;;
  *) fail "The uptime report's first run did not reach the Worker (\${line#uptime report: }). Check that this environment's Cloudflare plan was applied, then run the command again." 5 ;;
esac`,
  );
  return { ...spec, verify };
}

/**
 * The removal of the instances: each one's timer, config, key and state; with `shared`, the
 * script, the units and the folder once no other config is left. A setup or teardown plan removes
 * only instances whose config names its app; an undo removes any left behind.
 */
function uptimeReportRemoveScripts(plan: HostPlan, step: HostStep): StepScripts {
  const p = params(step, UptimeReportRemoveParams);
  return scripts({
    name: "uptime-report.remove",
    params: {
      APP: plan.purpose === "undo" ? "" : plan.app,
      INSTANCES: p.instances.join(" "),
      SHARED: p.shared,
      SCRIPT: UPTIME_REPORT_SCRIPT,
      SERVICE_UNIT: UPTIME_REPORT_SERVICE_UNIT,
      TIMER_UNIT: UPTIME_REPORT_TIMER_UNIT,
      CONFIG_DIR: UPTIME_REPORT_CONFIG_DIR,
      STATE_DIR: UPTIME_REPORT_STATE_DIR,
    },
    helpers: `gone() { [ ! -e "$1" ] && [ ! -L "$1" ]; }
# A config of an instance this removal does not name.
others_left() {
  for f in "$CONFIG_DIR"/*.conf; do
    [ -e "$f" ] || continue
    i=\${f##*/}
    case " $INSTANCES " in *" \${i%.conf} "*) ;; *) return 0 ;; esac
  done
  return 1
}`,
    verify: `  for i in $INSTANCES; do
    gone "$CONFIG_DIR/$i.conf" && gone "$CONFIG_DIR/$i.key" && gone "$STATE_DIR/$i" || return 1
    [ "$(systemctl is-enabled "opscrew-uptime-report@$i.timer" 2>/dev/null)" != enabled ] || return 1
  done
  if [ "$SHARED" = true ] && ! others_left; then
    gone "$SCRIPT" && gone "$SERVICE_UNIT" && gone "$TIMER_UNIT" && gone "$CONFIG_DIR" || return 1
  fi
  return 0`,
    apply: `# Another app's instance stays: an app's plan removes only those its configs name.
if [ -n "$APP" ]; then
  for i in $INSTANCES; do
    c="$CONFIG_DIR/$i.conf"
    if [ -f "$c" ] && ! grep -qx "app=$APP" "$c"; then
      fail "The uptime report $i on this server is not \\"$APP\\"'s, so OpsCrew does not remove it. Nothing was changed."
    fi
  done
fi
for i in $INSTANCES; do
  systemctl disable --now --quiet "opscrew-uptime-report@$i.timer" >/dev/null 2>&1 || true
  systemctl stop "opscrew-uptime-report@$i.service" >/dev/null 2>&1 || true
  rm -f "$CONFIG_DIR/$i.conf" "$CONFIG_DIR/$i.key"
  rm -rf "$STATE_DIR/$i"
done
if [ "$SHARED" = true ] && ! others_left; then
  rm -f "$SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"
  rm -rf "$CONFIG_DIR"
  for d in "$STATE_DIR" "$(dirname "$SCRIPT")"; do
    if [ -d "$d" ] && [ ! -L "$d" ] && [ -z "$(ls -A "$d")" ]; then rmdir "$d"; fi
  done
fi
systemctl daemon-reload`,
    failed: "OpsCrew's uptime report is still on the server.",
    doing: "removing the uptime report",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// edge: the shared edge goes with the last app (a teardown step only)

function edgeScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose !== "teardown") throw invalid(step, "purpose");
  // The folder goes only when OpsCrew created it (the plan says so). A folder of the user's own is
  // never read: the edge's containers, network and volumes go by their labels only.
  const p = params(step, z.object({ removeDir: z.boolean() }));
  return scripts({
    name: "edge.teardown",
    params: {
      DIR: EDGE_DIR,
      COMPOSE: p.removeDir ? `${EDGE_DIR}/compose.yaml` : "",
      PROJECT: EDGE_PROJECT,
      NETWORK: EDGE_PROJECT,
      REMOVE_DIR: p.removeDir,
    },
    helpers: `${PROJECT_HELPERS}
network_gone() {
  ! command -v docker >/dev/null 2>&1 || ! docker network inspect "$NETWORK" >/dev/null 2>&1
}`,
    verify: `  if [ "$REMOVE_DIR" = true ] && [ -e "$DIR" ]; then return 1; fi
  project_gone "$PROJECT" true || return 1
  network_gone`,
    apply: `if [ "$REMOVE_DIR" = true ] && [ -L "$DIR" ]; then fail "$DIR is a symbolic link; OpsCrew does not follow it."; fi
remove_project "$PROJECT" "$COMPOSE" "$DIR" true
# The apps' web services joined the edge's network; with the last app gone, so is the network.
if ! network_gone; then
  docker network rm "$NETWORK" >/dev/null || fail "The network $NETWORK is still in use, so OpsCrew could not remove it."
fi
if [ "$REMOVE_DIR" = true ]; then rm -rf "$DIR"; fi`,
    failed: "The shared edge is still on the server.",
    doing: "removing the shared edge",
    timeoutMs: 5 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// tunnel-connector and portainer: their own Compose projects, files rendered by the caller

const DirSchema = z
  .string()
  .regex(/^(\/[A-Za-z0-9._-]+){2,}$/)
  .refine((dir) => !dir.split("/").includes(".."), { message: "must not contain .." });

/** How a step runs: as root (servers the user owns) or as the SSH login (Hetzner, DigitalOcean). */
export type RunAs = "root" | "login";

const RunAsSchema = z.enum(["root", "login"]);

/** Root steps live in OpsCrew's root-owned directory (`rootDir`) only. */
function checkLocation(step: HostStep, dir: string, runAs: RunAs, rootDir: string): void {
  if (runAs === "root" && dir !== rootDir) throw invalid(step, "dir");
}

/** Shell helpers shared by the add-on scripts. */
const ADDON_HELPERS = `compose() { docker compose -p "$PROJECT" -f "$DIR/compose.yaml" "$@"; }
compose_is() { [ -f "$DIR/compose.yaml" ] && [ "$(sha256sum "$DIR/compose.yaml" | cut -d ' ' -f 1)" = "$1" ]; }
write_compose() { printf '%s' "$1" | base64 -d | write_file "$DIR/compose.yaml" 0600; }
running() { [ -n "$(compose ps --status running -q 2>/dev/null)" ]; }`;

const RemoveParams = z.object({
  remove: z.literal(true),
  deleteData: z.boolean().optional(),
  dir: DirSchema.optional(),
  runAs: RunAsSchema.optional(),
});

/** The scripts that remove an add-on's Compose project and its directory. */
function removeAddonScripts(
  plan: HostPlan,
  step: HostStep,
  addon: { name: "tunnel-connector" | "portainer"; dir: string; project: string; doing: string },
): StepScripts {
  const p = params(step, RemoveParams);
  const dir = p.dir ?? addon.dir;
  const runAs = p.runAs ?? "root";
  checkLocation(step, dir, runAs, addon.dir);
  // A teardown deletes the add-on's data with the app's; the tunnel connector keeps none.
  const deleteData =
    addon.name === "portainer" &&
    (plan.purpose === "teardown" ? plan.deleteData === true : p.deleteData === true);
  return scripts({
    name: `${addon.name}.remove`,
    params: {
      DIR: dir,
      PARENT: dir.slice(0, dir.lastIndexOf("/")),
      PROJECT: addon.project,
      DELETE_DATA: deleteData,
      ADDONS_ROOT,
      RUN_AS: runAs,
    },
    helpers: PROJECT_HELPERS,
    verify: `  [ ! -e "$DIR" ] || return 1
  project_gone "$PROJECT" "$DELETE_DATA" || return 1
  return 0`,
    apply: `remove_project "$PROJECT" "$DIR/compose.yaml" "$DIR" "$DELETE_DATA"
rm -rf "$DIR"
# OpsCrew's shared parents go too once they are empty.
if [ "$RUN_AS" = root ]; then
  for d in "$PARENT" "$ADDONS_ROOT"; do
    if [ -d "$d" ] && [ -z "$(ls -A "$d")" ]; then rmdir "$d"; fi
  done
fi`,
    failed: `OpsCrew's ${addon.name} is still on the server.`,
    doing: addon.doing,
    timeoutMs: 5 * MINUTE,
  });
}

/**
 * The app's own tunnel connector (`params.app`): a setup or teardown plan changes only its own
 * app's connector; an undo removes any app's that was left behind. `next`: the connector of the
 * Cloudflare account the app moves to, run beside the current one as its own Compose project
 * (`<app>-tunnel-next`) in `nextTunnelDir` as root, or as the login in a folder whose name ends in
 * `-next`, so it never touches the current one.
 */
function tunnelScripts(plan: HostPlan, step: HostStep): StepScripts {
  const { app, next } = params(
    step,
    z.object({ app: AppNameSchema, next: z.literal(true).optional() }),
  );
  if (plan.purpose !== "undo" && app !== plan.app) throw invalid(step, "app");
  // As root `checkLocation` holds the folder to `nextTunnelDir`; as the login its name says so.
  const { dir: given, runAs: whoRuns } = step.params;
  if (next === true && whoRuns === "login" && !String(given).endsWith("-next")) {
    throw invalid(step, "dir");
  }
  const rootDir = next === true ? nextTunnelDir(app) : tunnelDir(app);
  const project = next === true ? `${tunnelProject(app)}-next` : tunnelProject(app);
  if (plan.purpose !== "setup" || step.params.remove === true) {
    return removeAddonScripts(plan, step, {
      name: "tunnel-connector",
      dir: rootDir,
      project,
      doing: "removing the tunnel connector",
    });
  }
  const p = params(
    step,
    z.object({
      compose: ComposeTextSchema,
      tunnelId: TunnelIdSchema,
      needsToken: z.boolean(),
      dir: DirSchema.optional(),
      runAs: RunAsSchema.optional(),
      // The tunnel's token changed (`planTunnelToken`): written even when the rest is in place.
      rewrite: z.literal(true).optional(),
    }),
  );
  const dir = p.dir ?? rootDir;
  const runAs = p.runAs ?? "root";
  checkLocation(step, dir, runAs, rootDir);
  return scripts({
    name: "tunnel-connector",
    params: {
      DIR: dir,
      PROJECT: project,
      ADDONS_ROOT,
      TUNNELS_DIR: rootDir.slice(0, rootDir.lastIndexOf("/")),
      RUN_AS: runAs,
      COMPOSE_B64: base64(p.compose),
      COMPOSE_SHA256: sha256Hex(p.compose),
      TUNNEL_ID: p.tunnelId,
      NEEDS_TOKEN: p.needsToken,
    },
    helpers: ADDON_HELPERS,
    verify: `  [ -s "$DIR/tunnel.env" ] || return 1
  [ "$(head -n 1 "$DIR/tunnel.id" 2>/dev/null)" = "$TUNNEL_ID" ] || return 1
  compose_is "$COMPOSE_SHA256" || return 1
  running || return 1`,
    snapshot: `if [ -e "$DIR/compose.yaml" ]; then echo prev.installed=true; else echo prev.installed=false; fi`,
    apply: `umask 077
if [ "$RUN_AS" = root ]; then install -d -m 0700 "$ADDONS_ROOT" "$TUNNELS_DIR"; fi
install -d -m 0700 "$DIR"
token=''
IFS= read -r token || true
recreate=''
if [ -n "$token" ]; then
  case "$token" in
    *[!A-Za-z0-9+/=_.-]*) token=''; fail 'The tunnel token has unexpected characters, so it was not written.' ;;
  esac
  printf 'TUNNEL_TOKEN=%s\\n' "$token" | write_file "$DIR/tunnel.env" 0600
  token=''
  # A new token means a new connector container, so it really uses it.
  recreate=--force-recreate
elif [ "$NEEDS_TOKEN" = true ] || [ ! -s "$DIR/tunnel.env" ]; then
  fail 'No tunnel token arrived on standard input, so the tunnel connector was not set up.'
fi
# The tunnel id is not secret: it tells a later plan whether the tunnel was replaced.
printf '%s\\n' "$TUNNEL_ID" > "$DIR/tunnel.id"
write_compose "$COMPOSE_B64"
# shellcheck disable=SC2086 # recreate is empty or one flag.
compose up -d --remove-orphans --quiet-pull $recreate >/dev/null 2>&1 || fail 'The tunnel connector did not start (docker compose up failed).'
i=0
until compose logs --no-color --tail 300 2>/dev/null | grep -q 'Registered tunnel connection'; do
  i=$((i + 1))
  if [ "$i" -ge 45 ]; then fail 'The tunnel connector did not connect to Cloudflare within 90 seconds. Check that the server can reach Cloudflare on port 7844 (outbound) and that the tunnel still exists.'; fi
  sleep 2
done`,
    failed: "The tunnel connector is not running.",
    secrets: { names: ["tunnelToken"], required: p.needsToken },
    rewrite: p.rewrite === true,
    doing: "starting the Cloudflare Tunnel connector",
    timeoutMs: 10 * MINUTE,
  });
}

const PortainerParams = z.object({
  version: PortainerVersionSchema,
  dir: DirSchema,
  runAs: RunAsSchema,
  composeInitial: ComposeTextSchema,
  composeFinal: ComposeTextSchema,
  needsPassword: z.boolean(),
});

function portainerScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose !== "setup" || step.params.remove === true) {
    return removeAddonScripts(plan, step, {
      name: "portainer",
      dir: PORTAINER_DIR,
      project: PORTAINER_PROJECT,
      doing: "removing Portainer",
    });
  }
  const p = params(step, PortainerParams);
  checkLocation(step, p.dir, p.runAs, PORTAINER_DIR);
  return scripts({
    name: "portainer",
    params: {
      DIR: p.dir,
      RUN_AS: p.runAs,
      PROJECT: PORTAINER_PROJECT,
      PORT: PORTAINER_PORT,
      INITIAL_B64: base64(p.composeInitial),
      FINAL_B64: base64(p.composeFinal),
      FINAL_SHA256: sha256Hex(p.composeFinal),
      NEEDS_PASSWORD: p.needsPassword,
    },
    helpers: `${ADDON_HELPERS}
admin_check() { curl -ks -o /dev/null -w '%{http_code}' "https://127.0.0.1:$PORT/api/users/admin/check" 2>/dev/null || true; }
wait_up() {
  i=0
  while [ "$i" -lt 60 ]; do
    code=$(admin_check)
    case "$code" in 204|404) echo "$code"; return 0 ;; esac
    i=$((i + 1))
    sleep 2
  done
  return 1
}`,
    verify: `  compose_is "$FINAL_SHA256" || return 1
  [ ! -e "$DIR/admin_password" ] || return 1
  running || return 1`,
    snapshot: `if [ -e "$DIR/compose.yaml" ]; then echo prev.installed=true; else echo prev.installed=false; fi`,
    apply: `umask 077
if [ "$RUN_AS" = root ]; then install -d -m 0700 "$(dirname "$DIR")"; fi
install -d -m 0700 "$DIR"
if ! command -v curl >/dev/null 2>&1; then
  if [ "$(id -u)" = 0 ]; then apt_get update; apt_get install curl
  else fail 'curl is missing on the server; install it, then turn Portainer on again.'; fi
fi
pw=''
sent=false
IFS= read -r pw || true
if [ -n "$pw" ]; then
  sent=true
  printf '%s' "$pw" | write_file "$DIR/admin_password" 0600
  pw=''
  write_compose "$INITIAL_B64"
elif [ "$NEEDS_PASSWORD" = true ]; then
  fail 'No Portainer admin password arrived on standard input, so Portainer was not set up.'
else
  write_compose "$FINAL_B64"
fi
if ! compose up -d --remove-orphans --quiet-pull >/dev/null 2>&1; then
  rm -f "$DIR/admin_password"
  fail 'Portainer did not start (docker compose up failed).'
fi
code=$(wait_up) || code=none
if [ "$code" != 204 ]; then
  compose stop >/dev/null 2>&1 || true
  rm -f "$DIR/admin_password"
  if [ "$code" = 404 ] && [ "$sent" = true ]; then fail 'Portainer started without an admin account, so OpsCrew stopped it. Turn Portainer on again so OpsCrew can set the admin password.'; fi
  if [ "$code" = 404 ]; then fail 'Portainer has data on this server but no admin account, and no admin password reached the server, so OpsCrew stopped it. Run opscrew portainer disable --delete-data and turn Portainer on again, or copy the password file from the computer that turned Portainer on and run the command again.'; fi
  fail 'Portainer did not answer on 127.0.0.1:9443 within two minutes, so OpsCrew stopped it.'
fi
# The admin account exists: run without the one-time password file, then delete it.
if ! compose_is "$FINAL_SHA256"; then
  write_compose "$FINAL_B64"
  rm -f "$DIR/admin_password"
  compose up -d --remove-orphans >/dev/null 2>&1 || fail 'Portainer did not restart without its one-time password file.'
fi
rm -f "$DIR/admin_password"`,
    failed: "Portainer is not running as planned.",
    secrets: { names: ["portainerPassword"], required: p.needsPassword },
    doing: "setting up Portainer",
    timeoutMs: 10 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// check-key: the scheduled check's key, which can run only OpsCrew's fixed read-only command (feature 017)

/** A public key without its comment: `<type> <base64>`. */
const BareKeySchema = z.string().regex(/^[a-z0-9@.-]+ [A-Za-z0-9+/]+={0,3}$/);

/**
 * ERE for the lines of authorized_keys with exactly `comment` (the repository's check key comment
 * `opscrew-check:<owner>/<repo>`, or a preview key's), whatever their options.
 */
function commentRe(comment: string): string {
  return `[[:space:]]${comment.replaceAll(".", "\\.")}$`;
}

/**
 * Shell helpers of the restricted keys' scripts, which run as the deploy user: its
 * authorized_keys, and its lines other than those with `$KEY_RE` in `$others`. `read_others`
 * runs in the script's own shell, so a failed read stops it before any write.
 */
const KEY_HELPERS = `keys_file() { printf '%s/.ssh/authorized_keys' "$(getent passwd "$USER_NAME" | cut -d: -f6)"; }
read_others() {
  others=''
  if [ -f "$1" ]; then
    others=$(grep -vE "$KEY_RE" "$1") || [ $? -eq 1 ] || fail "OpsCrew could not read $1, so it changed nothing."
  fi
}`;

/**
 * `check-key`: the deploy user's authorized_keys holds one line with the repository's check
 * comment, `checkKeyLine`'s (a line with the same comment, an older command's included, is
 * replaced); removed, it holds none. Every other line stays, other repositories'
 * check keys included. It runs as the deploy user, and changes nothing when the file can't be
 * read.
 */
function checkKeyScripts(step: HostStep): StepScripts {
  const remove = step.params.remove === true;
  const p = params(step, z.object({ runAs: RunAsSchema, repository: RepositoryNameSchema }));
  const shared = {
    USER_NAME: "deploy",
    KEY_RE: commentRe(checkKeyComment(p.repository)),
    RUN_AS: p.runAs,
  };
  if (remove) {
    return scripts({
      name: "check-key.remove",
      params: shared,
      helpers: KEY_HELPERS,
      verify: `  k=$(keys_file)
  [ ! -f "$k" ] || ! grep -qE "$KEY_RE" "$k"`,
      apply: `k=$(keys_file)
if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
if [ -f "$k" ] && grep -qE "$KEY_RE" "$k"; then
  read_others "$k"
  if [ -n "$others" ]; then printf '%s\\n' "$others"; fi | write_file "$k" 0600
fi`,
      failed: "The scheduled check's key is still in the deploy user's authorized_keys.",
      asDeploy: true,
      doing: "removing the scheduled check's key",
      timeoutMs: 2 * MINUTE,
    });
  }
  const { publicKey, storageRoot, standby } = params(
    step,
    z.object({
      publicKey: BareKeySchema,
      storageRoot: StorageRootSchema.optional(),
      standby: z.literal(true).optional(),
    }),
  );
  return scripts({
    name: "check-key",
    params: { ...shared, LINE: checkKeyLine(publicKey, p.repository, storageRoot, standby) },
    helpers: KEY_HELPERS,
    verify: `  k=$(keys_file)
  [ -f "$k" ] && [ ! -L "$k" ] || return 1
  [ "$(grep -cE "$KEY_RE" "$k")" = 1 ] || return 1
  grep -qxF "$LINE" "$k"`,
    apply: `h=$(getent passwd "$USER_NAME" | cut -d: -f6)
if [ -z "$h" ] || [ "$h" = / ]; then fail "The $USER_NAME user has no home directory."; fi
if [ -L "$h/.ssh" ]; then fail "$h/.ssh is a symbolic link; OpsCrew does not follow it."; fi
install -d -m 0700 "$h/.ssh"
k="$h/.ssh/authorized_keys"
if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
read_others "$k"
{
  if [ -n "$others" ]; then printf '%s\\n' "$others"; fi
  printf '%s\\n' "$LINE"
} | write_file "$k" 0600`,
    failed: "The scheduled check's key is not in the deploy user's authorized_keys as planned.",
    asDeploy: true,
    doing: "adding the scheduled check's key",
    timeoutMs: 2 * MINUTE,
  });
}

/**
 * `unlock-key` (feature 081, ADR 0044): the deploy user's authorized_keys holds one line with
 * the app's unlock comment (`opscrew-unlock:<owner>/<repo>:<app>`), bound to
 * `sudo -n /usr/local/sbin/opscrew-unlock <app> check`. Removed, only that line goes.
 */
function unlockKeyScripts(step: HostStep): StepScripts {
  const remove = step.params.remove === true;
  const p = params(
    step,
    z.object({ runAs: RunAsSchema, repository: RepositoryNameSchema, app: AppNameSchema }),
  );
  const shared = {
    USER_NAME: "deploy",
    KEY_RE: commentRe(unlockKeyComment(p.repository, p.app)),
    RUN_AS: p.runAs,
  };
  if (remove) {
    return scripts({
      name: "unlock-key.remove",
      params: shared,
      helpers: KEY_HELPERS,
      verify: `  k=$(keys_file)
  [ ! -f "$k" ] || ! grep -qE "$KEY_RE" "$k"`,
      apply: `k=$(keys_file)
if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
if [ -f "$k" ] && grep -qE "$KEY_RE" "$k"; then
  read_others "$k"
  if [ -n "$others" ]; then printf '%s\\n' "$others"; fi | write_file "$k" 0600
fi`,
      failed: "The encryption unlock key is still in the deploy user's authorized_keys.",
      asDeploy: true,
      doing: "removing the encryption unlock key",
      timeoutMs: 2 * MINUTE,
    });
  }
  const { publicKey } = params(step, z.object({ publicKey: BareKeySchema }));
  return scripts({
    name: "unlock-key",
    params: { ...shared, LINE: unlockKeyLine(publicKey, p.repository, p.app) },
    helpers: KEY_HELPERS,
    verify: `  k=$(keys_file)
  [ -f "$k" ] && [ ! -L "$k" ] || return 1
  [ "$(grep -cE "$KEY_RE" "$k")" = 1 ] || return 1
  grep -qxF "$LINE" "$k"`,
    apply: `h=$(getent passwd "$USER_NAME" | cut -d: -f6)
if [ -z "$h" ] || [ "$h" = / ]; then fail "The $USER_NAME user has no home directory."; fi
if [ -L "$h/.ssh" ]; then fail "$h/.ssh is a symbolic link; OpsCrew does not follow it."; fi
install -d -m 0700 "$h/.ssh"
k="$h/.ssh/authorized_keys"
if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
read_others "$k"
{
  if [ -n "$others" ]; then printf '%s\\n' "$others"; fi
  printf '%s\\n' "$LINE"
} | write_file "$k" 0600`,
    failed: "The encryption unlock key is not in the deploy user's authorized_keys as planned.",
    asDeploy: true,
    doing: "adding the encryption unlock key",
    timeoutMs: 2 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// beszel and alloy: the monitoring add-ons, run as the deploy user (feature 017)

/** The files the step writes itself; a rendered file may not take their names. */
const OWN_ADDON_FILES = new Set([
  "hub.env",
  "agent.env",
  ...ALLOY_SECRET_FILES,
  "data",
  "agent_data",
]);

/** The prefix of the step parameters that hold the rendered files (`file:compose.yaml`). */
export const ADDON_FILE_PARAM = "file:";

/**
 * What a step's rendered files may be: their names, their text, the names the step keeps, and the
 * file that must be among them.
 */
interface FileRules {
  name: z.ZodType<string>;
  text: z.ZodType<string>;
  reserved: ReadonlySet<string>;
  required: string;
}

/** An add-on's files: at the root of its folder, each within the Compose text cap. */
const ADDON_FILE_RULES: FileRules = {
  name: AddonFileNameSchema,
  text: ComposeTextSchema,
  reserved: OWN_ADDON_FILES,
  required: "compose.yaml",
};

/**
 * The rendered files in a step's parameters (`file:<name>`), sorted by name, each as `rules`
 * allow, with the required one (`compose.yaml` for the add-ons) among them.
 */
function addonFiles(step: HostStep, rules: FileRules = ADDON_FILE_RULES): [string, string][] {
  const files = Object.entries(step.params)
    .filter(([key]) => key.startsWith(ADDON_FILE_PARAM))
    .map(([key, content]): [string, unknown] => [key.slice(ADDON_FILE_PARAM.length), content])
    .sort(([a], [b]) => a.localeCompare(b));
  for (const [name, content] of files) {
    if (!rules.name.safeParse(name).success || rules.reserved.has(name)) {
      throw invalid(step, `file name ${name}`);
    }
    if (!rules.text.safeParse(content).success) throw invalid(step, `file ${name}`);
  }
  if (!files.some(([name]) => name === rules.required)) throw invalid(step, rules.required);
  return files as [string, string][];
}

/** The Beszel hub's public key line, as `ssh-keygen` writes it without a comment. */
export const HubPublicKeySchema = z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/=]+$/, {
  message: "must be the hub's public key (ssh-ed25519 …)",
});

const EmailSchema = z
  .string()
  .regex(/^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,63}$/);

const AddonParams = z.object({
  runAs: RunAsSchema,
  /** Beszel only: `hub` (the dashboard and the agent) or `agent` (connected out to the user's hub). */
  mode: z.enum(["hub", "agent"]).optional(),
  /** Beszel's hub mode only: the dashboard user's email. */
  email: EmailSchema.optional(),
  /** Beszel's hub mode only: the hub's public key (not secret), the agent's `KEY`. */
  hubKey: HubPublicKeySchema.optional(),
  /** Alloy with destinations only (feature 020): the server it runs on, `app` or an extra one. */
  server: ServerNameSchema.optional(),
  /** Alloy with destinations only: where it sends, space-separated in `ALLOY_DESTINATIONS` order. */
  destinations: spaceList.pipe(z.array(z.enum(ALLOY_DESTINATIONS)).min(1)).optional(),
  /**
   * Alloy on Postgres's server, with monitoring: the Postgres service's name on the app's network,
   * the host of the monitoring login's data source.
   */
  postgresHost: ServiceNameSchema.optional(),
  ...RewriteParams.shape,
});
type AddonSettings = z.infer<typeof AddonParams>;

/** What differs between the add-ons and Beszel's modes. */
interface AddonVariant {
  secrets: SecretName[];
  /** The files the step writes from stdin, which must be there (non-empty). */
  secretFiles: string[];
  /** Alloy's files of another variant, removed by the apply (a secret no longer used). */
  staleFiles?: string[];
  /** Folders the containers write, bind-mounted, the deploy user's. */
  dataDirs: string[];
  /** The rendered file whose token placeholder the step fills in ("" for none). */
  templated: string;
  /** Reads the secrets from stdin into variables, and checks them. */
  read: string;
  /** Changes the running add-on before its files are written (Beszel's hub password). */
  change?: string;
  /** Writes the secret files (and Alloy's masking file) from those variables. */
  write: string;
}

/** Where Beszel's hub answers on its server: its loopback port. */
const BESZEL_HUB_URL = "http://127.0.0.1:8090";

/**
 * Beszel's hub makes its dashboard's user and its superuser (the same email and password) from
 * `hub.env` at its first start only. In a rotation (`ROTATE`, the step's `rewrite`), a password
 * other than `hub.env`'s is set in the running hub first, through its PocketBase API on the
 * server's loopback, then `hub.env` is written: the hub signs in its superuser with the new
 * password (a run that already set it) or the one in `hub.env` (none without the file: it fails
 * closed), then both accounts get the new one. `curl` reads its whole configuration, values
 * included, from its stdin, so none is on a command line. Outside a rotation the hub is not asked.
 */
const BESZEL_HUB_PASSWORD = `hub_curl() { curl -fsS --max-time 30 -K - 2>/dev/null; }
hub_id() { sed -n 's/.*[{,]"id":"\\([a-z0-9]*\\)".*/\\1/p'; }
hub_password() {
  command -v curl >/dev/null 2>&1 || fail "curl is missing on the server, so OpsCrew could not change the password of Beszel's dashboard. Install curl, then run the command again."
  all_running || fail "Beszel's hub does not run on the server, so OpsCrew could not change the password of its dashboard; check docker compose -p $PROJECT ps."
  auth=''
  for try in "$pw" "$hub_old"; do
    [ -n "$try" ] || continue
    auth=$(printf 'url = %s/api/collections/_superusers/auth-with-password\\nheader = "Content-Type: application/json"\\ndata = {"identity":"%s","password":"%s"}\\n' "$HUB_URL" "$EMAIL" "$try" | hub_curl) && break
    auth=''
  done
  try=''
  [ -n "$auth" ] || fail "Beszel's hub accepts neither the dashboard password OpsCrew keeps nor the new one, so OpsCrew changed nothing on it. If you changed the password in Beszel's dashboard, set it back to the one OpsCrew keeps there, then run the command again."
  tok=$(printf '%s' "$auth" | sed -n 's/.*"token":"\\([^"]*\\)".*/\\1/p')
  sid=$(printf '%s' "$auth" | hub_id)
  auth=''
  uid=$(printf 'url = %s/api/collections/users/records\\nget\\ndata-urlencode = filter=email="%s"\\ndata-urlencode = fields=id\\nheader = "Authorization: %s"\\n' "$HUB_URL" "$EMAIL" "$tok" | hub_curl | hub_id)
  if [ -z "$tok" ] || [ -z "$sid" ] || [ -z "$uid" ]; then
    tok=''
    fail "Beszel's hub did not answer as OpsCrew expects, so the password of its dashboard was not changed."
  fi
  for record in "users/records/$uid" "_superusers/records/$sid"; do
    printf 'url = %s/api/collections/%s\\nrequest = PATCH\\nheader = "Content-Type: application/json"\\nheader = "Authorization: %s"\\ndata = {"password":"%s","passwordConfirm":"%s"}\\n' "$HUB_URL" "$record" "$tok" "$pw" "$pw" | hub_curl >/dev/null || { tok=''; fail "Beszel's hub did not take the new password of its dashboard, so OpsCrew left its files as they were."; }
  done
  tok=''
}
if [ "$ROTATE" = true ]; then
  hub_old=''
  if [ -f "$DIR/hub.env" ] && [ ! -L "$DIR/hub.env" ]; then hub_old=$(sed -n 's/^USER_PASSWORD=//p' "$DIR/hub.env"); fi
  if [ "$hub_old" != "$pw" ]; then hub_password; fi
  hub_old=''
fi`;

function readLines(names: string[]): string {
  return [
    ...names.map((name) => `${name}=''`),
    ...names.map((name) => `IFS= read -r ${name} || true`),
  ].join("\n");
}

const refuse = (what: string, product: string) =>
  `fail 'No valid ${what} arrived on standard input, so ${product} was not set up.'`;

/**
 * Alloy's secrets and files: feature 017's step (no destinations) sends to Grafana Cloud with its
 * token. With destinations, the token only for Grafana Cloud, and on Postgres's server the
 * monitoring login's whole data source (research R7 "Postgres": Alloy reads it as one secret).
 * The password is letters and digits only, so it goes into the URL as it is. A secret file or
 * destinations file another variant wrote goes.
 */
function alloyVariant(p: AddonSettings): AddonVariant {
  const cloud = p.destinations === undefined || p.destinations.includes("grafanaCloud");
  const postgres = p.postgresHost !== undefined;
  const [cloudFile, postgresFile] = ALLOY_SECRET_FILES;
  const lines = <T>(on: boolean, ...items: T[]): T[] => (on ? items : []);
  return {
    secrets: [
      ...lines<SecretName>(cloud, "grafanaCloudToken"),
      ...lines<SecretName>(postgres, "monitoringPostgresPassword"),
    ],
    secretFiles: [...lines(cloud, cloudFile), ...lines(postgres, postgresFile)],
    staleFiles: [
      ...lines(!cloud, cloudFile),
      ...lines(!postgres, postgresFile),
      ...lines(p.destinations === undefined, ALLOY_DESTINATIONS_FILE),
      ...lines(!postgres, ALLOY_POSTGRES_HOST_FILE),
    ],
    dataDirs: ["data"],
    templated: "",
    read: alloySecretReadLines(cloud, postgres).join("\n"),
    write: [
      ...alloySecretWriteLines("$DIR", cloud, postgres),
      ...lines(
        p.destinations !== undefined,
        `printf '%s\\n' "$DESTINATIONS" | put "$DIR/${ALLOY_DESTINATIONS_FILE}"`,
      ),
      `# Alloy reads the app's masking file, which the deploy job writes; until then, one that never
# matches. The app's folder may not be there before the first deploy.
appdir=$(dirname "$MASK")
if [ -L "$appdir" ] || [ -L "$MASK" ]; then fail "$appdir holds a symbolic link; OpsCrew does not follow it."; fi
if [ ! -d "$appdir" ]; then
  install -d -m 0750 "$appdir"
  if [ -n "$owner" ]; then chown "$owner" "$appdir"; fi
fi
if [ ! -e "$MASK" ]; then printf '%s' "$EMPTY_MASK" | put "$MASK"; fi`,
    ].join("\n"),
  };
}

function addonVariant(kind: AddonKind, p: AddonSettings): AddonVariant {
  if (kind === "alloy") return alloyVariant(p);
  if (p.mode === "agent") {
    return {
      secrets: ["beszelToken"],
      secretFiles: ["agent.env"],
      dataDirs: ["agent_data"],
      templated: "",
      read: `${readLines(["token"])}
case "$token" in ''|*[!A-Za-z0-9-]*) token=''; ${refuse("Beszel agent token", "Beszel")} ;; esac`,
      write: `printf 'TOKEN=%s\\n' "$token" | put "$DIR/agent.env"`,
    };
  }
  return {
    secrets: ["beszelPassword", "beszelToken", "beszelHubKey"],
    secretFiles: ["hub.env", "agent.env", "config.yml", "data/id_ed25519"],
    dataDirs: ["data", "agent_data"],
    templated: "config.yml",
    read: `${readLines(["pw", "token", "key"])}
case "$pw" in ''|*[!A-Za-z0-9_-]*) pw=''; ${refuse("Beszel dashboard password", "Beszel")} ;; esac
case "$token" in *[!0-9a-f]*) token='' ;; esac
if [ "\${#token}" -ne 48 ]; then token=''; ${refuse("Beszel agent token", "Beszel")}; fi
case "$key" in ''|*[!A-Za-z0-9+/=]*) key=''; ${refuse("Beszel hub key", "Beszel")} ;; esac`,
    change: BESZEL_HUB_PASSWORD,
    // The hub reads its key from its data folder at the first start (spike result 2); its public
    // half (the plan's, not secret) is the agent's KEY.
    write: `printf '%s' "$key" | base64 -d | put "$DIR/data/id_ed25519"
key=''
printf 'USER_EMAIL=%s\\nUSER_PASSWORD=%s\\n' "$EMAIL" "$pw" | put "$DIR/hub.env"
pw=''
printf 'TOKEN=%s\\nKEY=%s\\n' "$token" "$HUB_KEY" | put "$DIR/agent.env"`,
  };
}

/** Shell helpers of the add-on scripts. */
const MONITOR_HELPERS = `${COMPOSE_HELPERS}
${IDS_HELPER}
files_ok() {
  [ -f "$DIR/.opscrew-files" ] && [ "$(cat "$DIR/.opscrew-files")" = "$MANIFEST" ] || return 1
  for entry in $PLAIN; do [ "$(sum_of "$DIR/\${entry%%:*}")" = "\${entry#*:}" ] || return 1; done
  for f in $SECRET_FILES; do [ -s "$DIR/$f" ] || return 1; done
  [ -z "$POSTGRES_HOST" ] || [ "$(cat "$DIR/${ALLOY_POSTGRES_HOST_FILE}" 2>/dev/null)" = "$POSTGRES_HOST" ] || return 1
  for f in $STALE_FILES; do [ ! -e "$DIR/$f" ] && [ ! -L "$DIR/$f" ] || return 1; done
  [ -z "$DESTINATIONS" ] || [ "$(cat "$DIR/${ALLOY_DESTINATIONS_FILE}" 2>/dev/null)" = "$DESTINATIONS" ] || return 1
  for d in $DATA_DIRS; do [ -d "$DIR/$d" ] && [ ! -L "$DIR/$d" ] || return 1; done
  [ -z "$MASK" ] || [ -f "$MASK" ] || return 1
  [ "$(cat "$DIR/.env" 2>/dev/null)" = "$(ids)" ]
}`;

/**
 * `beszel` and `alloy`: the files `renderAddon` rendered (`file:<name>` parameters), the secrets
 * from stdin, the `.env` with the deploy user's ids and the data folders, all the deploy user's
 * (the rendered files without a secret 0644, the others 0600, folders 0700), then
 * `docker compose up -d` until every container runs, with `--force-recreate` only when a file the
 * containers read changed (a running container sees a new file only when recreated). As root
 * on a server the user owns (in `/srv/opscrew/addons/<name>`), as the deploy user on one OpsCrew
 * created (in `/home/deploy/opscrew/addons/<name>`). Alloy on any server of the app (feature
 * 020) names the server and its destinations, and on Postgres's server the Postgres host.
 */
function addonScripts(
  plan: HostPlan,
  step: HostStep,
  kind: Exclude<AddonKind, "monitoring">,
): StepScripts {
  if (kind === "alloy" && step.params.shared === true) {
    if (plan.purpose !== "setup" || step.params.remove === true) {
      return sharedAlloyRemoveScripts(plan, step);
    }
    return sharedAlloyScripts(plan, step);
  }
  if (plan.purpose !== "setup" || step.params.remove === true) {
    return addonRemoveScripts(plan, step, kind);
  }
  const p = params(step, AddonParams);
  if ((kind === "beszel") !== (p.mode !== undefined)) throw invalid(step, "mode");
  if ((p.mode === "hub") !== (p.email !== undefined)) throw invalid(step, "email");
  if ((p.mode === "hub") !== (p.hubKey !== undefined)) throw invalid(step, "hubKey");
  if ((p.server === undefined) !== (p.destinations === undefined)) throw invalid(step, "server");
  if (kind !== "alloy" && p.server !== undefined) throw invalid(step, "destinations");
  // Postgres's figures go to the monitoring stack only.
  if (p.postgresHost !== undefined && p.destinations?.includes("monitoring") !== true) {
    throw invalid(step, "postgresHost");
  }
  const files = addonFiles(step);
  const variant = addonVariant(kind, p);
  const what = p.mode === "agent" ? "Beszel's agent" : ADDON_NAMES[kind].runs;
  const templated = files.find(([name]) => name === variant.templated);
  if (variant.templated !== "" && !templated?.[1].includes(BESZEL_TOKEN_PLACEHOLDER)) {
    throw invalid(step, `${variant.templated} has no token placeholder`);
  }
  const dir = addonDir(kind, p.runAs);
  const app = AppNameSchema.safeParse(plan.app);
  if (kind === "alloy" && !app.success) throw invalid(step, "app");
  const sums = files.map(([name, content]) => `${name}:${sha256Hex(content)}`);
  return scripts({
    name: kind,
    params: {
      DIR: dir,
      PARENT: dir.slice(0, dir.lastIndexOf("/")),
      RUN_AS: p.runAs,
      USER_NAME: "deploy",
      PROJECT: ADDON_PROJECTS[kind],
      EMAIL: p.email ?? "",
      HUB_KEY: p.hubKey ?? "",
      ...(variant.change === undefined
        ? {}
        : { HUB_URL: BESZEL_HUB_URL, ROTATE: p.rewrite === true }),
      MASK: kind === "alloy" && app.success ? maskFilePath(app.data) : "",
      EMPTY_MASK,
      FILES: files.map(([name, content]) => `${name}:${base64(content)}`).join(" "),
      MANIFEST: sums.join(" "),
      PLAIN: sums.filter((entry) => !entry.startsWith(`${variant.templated}:`)).join(" "),
      TEMPLATED: variant.templated,
      PLACEHOLDER: BESZEL_TOKEN_PLACEHOLDER,
      SECRET_FILES: variant.secretFiles.join(" "),
      STALE_FILES: (variant.staleFiles ?? []).join(" "),
      DESTINATIONS: p.destinations?.join(" ") ?? "",
      POSTGRES_HOST: p.postgresHost ?? "",
      DATA_DIRS: variant.dataDirs.join(" "),
      // Every file the step writes that its containers read: the rendered ones and the secrets.
      READ_FILES: [...new Set([...files.map(([name]) => name), ...variant.secretFiles])].join(" "),
      WHAT: what,
    },
    helpers: MONITOR_HELPERS,
    verify: `  files_ok || return 1
  all_running`,
    snapshot: `if [ -e "$DIR/compose.yaml" ]; then echo prev.installed=true; else echo prev.installed=false; fi`,
    apply: `umask 077
getent passwd "$USER_NAME" >/dev/null 2>&1 || fail "The $USER_NAME user is missing, so OpsCrew cannot run $WHAT as it."
owner=''
if [ "$RUN_AS" = root ]; then
  install -d -m 0700 "$PARENT"
  owner="$(id -u "$USER_NAME"):$(id -g "$USER_NAME")"
fi
${variant.read}
own_dir "$DIR"
for d in $DATA_DIRS; do own_dir "$DIR/$d"; done
# The files the containers read, as they are before this apply writes them: a changed one
# reaches a running container only when Compose recreates it.
read_sums() { for f in $READ_FILES; do printf '%s:%s\\n' "$f" "$(sum_of "$DIR/$f")"; done; }
before=$(read_sums)
${variant.change === undefined ? "" : `${variant.change}\n`}${variant.write}
for f in $STALE_FILES; do rm -f "$DIR/$f"; done
# The containers run as the deploy user: Compose reads its ids from .env.
ids | put "$DIR/.env"
for entry in $FILES; do
  name=\${entry%%:*}
  if [ "$name" = "$TEMPLATED" ]; then
    # The token goes through the environment, never a command line.
    printf '%s' "\${entry#*:}" | base64 -d | T="$token" P="$PLACEHOLDER" awk '{ out = ""; while ((i = index($0, ENVIRON["P"])) > 0) { out = out substr($0, 1, i - 1) ENVIRON["T"]; $0 = substr($0, i + length(ENVIRON["P"])) } print out $0 }' | put "$DIR/$name"
  else
    # No secret in it; readable by the Docker proxy, which runs as root without capabilities.
    printf '%s' "\${entry#*:}" | base64 -d | put "$DIR/$name" 0644
  fi
done
token=''
# Recreated only when a file changed now, or since the last start that went through: the list
# of files is written once the containers run them.
recreate=''
if [ "$(read_sums)" != "$before" ] || [ "$(cat "$DIR/.opscrew-files" 2>/dev/null)" != "$MANIFEST" ]; then
  recreate=--force-recreate
fi
# shellcheck disable=SC2086 # recreate is empty or one flag.
compose up -d --remove-orphans --quiet-pull $recreate >/dev/null 2>&1 || fail "$WHAT did not start (docker compose up failed)."
printf '%s\\n' "$MANIFEST" | put "$DIR/.opscrew-files"
i=0
until all_running; do
  i=$((i + 1))
  if [ "$i" -ge 30 ]; then fail "$WHAT did not keep all its containers running within a minute. See docker compose -p $PROJECT logs on the server."; fi
  sleep 2
done`,
    failed: `${what} is not running as planned.`,
    rewrite: p.rewrite === true,
    ...(variant.secrets.length > 0 ? { secrets: { names: variant.secrets, required: true } } : {}),
    doing: `starting ${what}`,
    timeoutMs: 10 * MINUTE,
  });
}

/**
 * The monitoring stack's files: by path in its folder, each non-empty text without NUL bytes
 * within its cap, never its password file's name.
 */
const STACK_FILE_RULES: FileRules = {
  name: StackPathSchema,
  text: textUpTo(MAX_STACK_FILE_BYTES),
  reserved: new Set([GRAFANA_ADMIN_CREDENTIAL]),
  required: "compose.yaml",
};

/** The folders the stack's files are in, each after its parent (`grafana`, `grafana/dashboards`). */
function stackDirs(paths: readonly string[]): string[] {
  const dirs = paths.flatMap((path) => {
    const parts = path.split("/").slice(0, -1);
    return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  });
  return [...new Set(dirs)].sort();
}

/** Shell helpers of the monitoring stack's scripts. */
const STACK_HELPERS = `${COMPOSE_HELPERS}
sums_ok() {
  for entry in $MANIFEST; do [ "$(sum_of "$DIR/\${entry%%:*}")" = "\${entry#*:}" ] || return 1; done
}
files_ok() {
  [ -f "$DIR/.opscrew-files" ] && [ "$(cat "$DIR/.opscrew-files")" = "$MANIFEST" ] || return 1
  sums_ok || return 1
  c="$DIR/$CREDENTIAL"
  [ -s "$c" ] && [ ! -L "$c" ] && [ "$(stat -c '%u:%g:%a' "$c")" = 0:0:640 ]
}`;

/**
 * `monitoring` (feature 020): the stack's files as rendered (`file:<path>` parameters, compared by
 * their SHA-256), the deploy user's (folders 0755, files 0644: each service reads them as its
 * image's own user), and Grafana's admin password from stdin in a root-only file Grafana reads
 * through its group 0 (`root:root 0640`, research R7 S3). The files reach the server on stdin
 * after the password, so the dashboards need not fit in the script. Then
 * `docker compose up -d --wait`: the stack's services have healthchecks. It always runs as root,
 * for the password file (through Docker on a server OpsCrew created); `runAs` names the server's
 * kind, which sets its folder (`addonDir`). The check is the files' hashes, the password file and
 * every service running, never with `rewrite` (a rotation, feature 025): Grafana reads the file
 * only when it first makes its admin, so then (`ROTATE`) a password other than the file's is set
 * in the running Grafana first (`grafana cli admin reset-admin-password --password-from-stdin` in its
 * container), then written to the file; a failure leaves the file as it was, so a re-run sets it.
 */
function monitoringScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose !== "setup" || step.params.remove === true) {
    return monitoringRemoveScripts(plan, step);
  }
  const { runAs, rewrite } = params(step, z.object({ runAs: RunAsSchema, ...RewriteParams.shape }));
  const files = addonFiles(step, STACK_FILE_RULES);
  const paths = files.map(([path]) => path);
  const dir = addonDir("monitoring", runAs);
  return scripts({
    name: "monitoring",
    params: {
      DIR: dir,
      PARENT: dir.slice(0, dir.lastIndexOf("/")),
      RUN_AS: runAs,
      USER_NAME: "deploy",
      PROJECT: ADDON_PROJECTS.monitoring,
      CREDENTIAL: GRAFANA_ADMIN_CREDENTIAL,
      PATHS: paths.join(" "),
      DIRS: stackDirs(paths).join(" "),
      MANIFEST: files.map(([path, content]) => `${path}:${sha256Hex(content)}`).join(" "),
      ROTATE: rewrite === true,
    },
    helpers: STACK_HELPERS,
    verify: `  files_ok || return 1
  all_running`,
    snapshot: `if [ -e "$DIR/compose.yaml" ]; then echo prev.installed=true; else echo prev.installed=false; fi`,
    apply: `umask 077
getent passwd "$USER_NAME" >/dev/null 2>&1 || fail "The $USER_NAME user is missing, so OpsCrew cannot set up the monitoring stack."
owner="$(id -u "$USER_NAME"):$(id -g "$USER_NAME")"
pw=''
IFS= read -r pw || true
case "$pw" in ''|*[!A-Za-z0-9_-]*) pw=''; ${refuse("Grafana admin password", "the monitoring stack")} ;; esac
# On a server the user owns the add-ons' parent is root's; on one OpsCrew created, the deploy user's.
if [ "$RUN_AS" = root ]; then
  install -d -m 0700 "$PARENT"
else
  for d in "$(dirname "$PARENT")" "$PARENT"; do own_dir "$d"; done
fi
own_dir "$DIR"
for d in $DIRS; do own_dir "$DIR/$d" 0755; done
# A rewritten file reaches a running service only when Compose recreates it: decided before
# anything is written, so a file edited on the server counts too. The list of files is written
# once the stack is up, so a failed start recreates it the next time.
recreate=''
files_ok || recreate=--force-recreate
# Grafana (user 472, group 0) reads its password through its group.
if [ -L "$DIR/$CREDENTIAL" ]; then fail "$DIR/$CREDENTIAL is a symbolic link; OpsCrew does not follow it."; fi
# Grafana reads the file only when it first makes its admin: in a rotation, a password other than
# the file's is set in the running Grafana first, through its CLI in its container, on stdin.
if [ "$ROTATE" = true ] && { [ ! -f "$DIR/$CREDENTIAL" ] || [ "$(cat "$DIR/$CREDENTIAL")" != "$pw" ]; }; then
  if ! printf '%s\\n' "$pw" | compose exec -T grafana grafana cli admin reset-admin-password --password-from-stdin >/dev/null 2>&1; then
    pw=''
    fail "The running Grafana did not take its new admin password (grafana cli admin reset-admin-password failed), so OpsCrew left its password file as it was. Check that the monitoring stack runs: docker compose -p $PROJECT ps on the server."
  fi
fi
printf '%s' "$pw" | write_file "$DIR/$CREDENTIAL" 0640 0:0
pw=''
# Then the files, one line of base64 each, in the order of $PATHS. None holds a secret.
for path in $PATHS; do
  b64=''
  IFS= read -r b64 || true
  [ -n "$b64" ] || fail "The monitoring stack's file $path did not arrive on standard input, so OpsCrew stopped."
  printf '%s' "$b64" | base64 -d | put "$DIR/$path" 0644
done
sums_ok || fail "The monitoring stack's files on the server are not the planned ones, so OpsCrew stopped."
# shellcheck disable=SC2086 # recreate is empty or one flag.
compose up -d --wait --wait-timeout 300 --remove-orphans --quiet-pull $recreate >/dev/null 2>&1 || fail "The monitoring stack was not up and healthy within five minutes (docker compose up --wait failed). See docker compose -p $PROJECT ps and logs on the server."
printf '%s\\n' "$MANIFEST" | put "$DIR/.opscrew-files"`,
    failed: "The monitoring stack is not running as planned.",
    rewrite: rewrite === true,
    secrets: { names: ["grafanaAdminPassword"], required: true },
    payload: files.map(([, content]) => `${base64(content)}\n`).join(""),
    doing: "starting the monitoring stack",
    timeoutMs: 15 * MINUTE,
  });
}

/** The last lines of the add-ons' and the monitoring stack's removals. */
const ADDON_PARENTS_CLEANUP = `# The add-ons' parent goes too once it is empty, and on a server the user owns OpsCrew's root.
if [ -d "$PARENT" ] && [ -z "$(ls -A "$PARENT")" ]; then rmdir "$PARENT"; fi
if [ "$RUN_AS" = root ] && [ -d "$ADDONS_ROOT" ] && [ -z "$(ls -A "$ADDONS_ROOT")" ]; then
  rmdir "$ADDONS_ROOT"
fi`;

/**
 * Removes the monitoring stack: `docker compose down`, then its folder (its password file
 * included); its volumes (the figures, the logs and Grafana's own data) only with `removeData`,
 * which only a plan that deletes data may have (approved with allowDestroy and the typed name).
 * Volumes that stay are still their owner's: the check says so (`addon.history=kept`, as for
 * Beszel's history), and the host record keeps the owner until it removes them.
 */
function monitoringRemoveScripts(plan: HostPlan, step: HostStep): StepScripts {
  const p = params(
    step,
    z.object({ remove: z.literal(true), runAs: RunAsSchema, removeData: z.boolean() }),
  );
  if (p.removeData && plan.deleteData !== true) throw invalid(step, "removeData");
  const dir = addonDir("monitoring", p.runAs);
  return scripts({
    name: "monitoring.remove",
    params: {
      DIR: dir,
      PARENT: dir.slice(0, dir.lastIndexOf("/")),
      PROJECT: ADDON_PROJECTS.monitoring,
      REMOVE_DATA: p.removeData,
      ADDONS_ROOT,
      RUN_AS: p.runAs,
    },
    helpers: PROJECT_HELPERS,
    snapshot: `if [ "$REMOVE_DATA" != true ] && [ -n "$(label_ids volume "$PROJECT")" ]; then echo addon.history=kept; fi`,
    verify: `  project_gone "$PROJECT" "$REMOVE_DATA" || return 1
  [ ! -e "$DIR" ] && [ ! -L "$DIR" ]`,
    apply: `remove_project "$PROJECT" "$DIR/compose.yaml" "$DIR" "$REMOVE_DATA"
rm -rf "$DIR"
${ADDON_PARENTS_CLEANUP}`,
    failed: "The monitoring stack is still on the server.",
    doing: p.removeData
      ? "removing the monitoring stack and its data"
      : "removing the monitoring stack",
    timeoutMs: 5 * MINUTE,
  });
}

/**
 * Removes an add-on: its containers and its volumes (only the Docker proxy's socket), its files
 * and secrets, and its data folders, except Beszel's history (`data/`) with `keepData`. Alloy's
 * removal also deletes the app's masking file (it holds the app's secret values).
 */
function addonRemoveScripts(plan: HostPlan, step: HostStep, kind: AddonKind): StepScripts {
  const p = params(
    step,
    z.object({ remove: z.literal(true), runAs: RunAsSchema, keepData: z.boolean() }),
  );
  if (kind === "alloy" && p.keepData) throw invalid(step, "keepData");
  const app = AppNameSchema.safeParse(plan.app);
  if (kind === "alloy" && !app.success) throw invalid(step, "app");
  const dir = addonDir(kind, p.runAs);
  const { runs: what } = ADDON_NAMES[kind];
  return scripts({
    name: `${kind}.remove`,
    params: {
      DIR: dir,
      PARENT: dir.slice(0, dir.lastIndexOf("/")),
      PROJECT: ADDON_PROJECTS[kind],
      KEEP_DATA: p.keepData,
      MASK: kind === "alloy" && app.success ? maskFilePath(app.data) : "",
      ADDONS_ROOT,
      RUN_AS: p.runAs,
    },
    helpers: PROJECT_HELPERS,
    // The apply keeps the add-on's owner in the host record only while a history really stays.
    snapshot: `if [ "$KEEP_DATA" = true ] && [ ! -L "$DIR" ] && [ -d "$DIR/data" ] && [ ! -L "$DIR/data" ]; then echo addon.history=kept; fi`,
    verify: `  project_gone "$PROJECT" true || return 1
  if [ "$KEEP_DATA" = true ]; then
    [ -z "$(ls -A "$DIR" 2>/dev/null | grep -vx data)" ] || return 1
  else
    [ ! -e "$DIR" ] && [ ! -L "$DIR" ] || return 1
  fi
  [ -z "$MASK" ] || [ ! -e "$MASK" ]`,
    apply: `remove_project "$PROJECT" "$DIR/compose.yaml" "$DIR" true
if [ -L "$DIR" ] || [ "$KEEP_DATA" != true ]; then
  rm -rf "$DIR"
elif [ -d "$DIR" ]; then
  for f in "$DIR"/* "$DIR"/.[!.]*; do
    if [ ! -e "$f" ] && [ ! -L "$f" ]; then continue; fi
    if [ "$f" = "$DIR/data" ]; then continue; fi
    rm -rf "$f"
  done
  # No history to keep (Beszel's agent): the folder goes too.
  if [ -z "$(ls -A "$DIR")" ]; then rmdir "$DIR"; fi
fi
if [ -n "$MASK" ]; then rm -f "$MASK"; fi
${ADDON_PARENTS_CLEANUP}`,
    failed: `${what} is still on the server.`,
    doing: `removing ${what}`,
    timeoutMs: 5 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// previews: a preview environment's recipe, its restricted key and its cleanup (feature 022)

/**
 * A preview recipe's files: by path in its folder, each non-empty text without NUL bytes within
 * its cap, the preview command among them; never the values file or the command's log.
 */
const RECIPE_FILE_RULES: FileRules = {
  name: RecipePathSchema,
  text: textUpTo(MAX_RECIPE_FILE_BYTES),
  reserved: new Set(RECIPE_LEFT_OUT),
  required: PREVIEW_COMMAND_FILE,
};

/** A preview's pull request number, as the preview command accepts it. */
const PreviewNumberSchema = z.string().regex(/^[1-9][0-9]{0,5}$/);

/**
 * A crontab in `$tab` (`read_tab`, with `crontab`'s arguments: `-u deploy` as root, none as the
 * user itself; none is empty, and so is a server without the crontab command; anything else
 * unreadable fails), how many of its lines match `$CRON_RE` (`cron_count`), and `drop_cron`, which
 * writes it back without them (with the same arguments as `read_tab`).
 */
const CRON_HELPERS = `read_tab() {
  tab=''
  command -v crontab >/dev/null 2>&1 || return 0
  if tab=$(crontab "$@" -l 2>&1); then return 0; fi
  case "$tab" in "no crontab for "*) tab=''; return 0 ;; esac
  return 1
}
cron_count() { printf '%s\\n' "$tab" | grep -cE "$CRON_RE"; }
drop_cron() {
  rest=$(printf '%s\\n' "$tab" | grep -vE "$CRON_RE") || rest=''
  if [ -n "$rest" ]; then printf '%s\\n' "$rest"; fi | crontab "$@" - || fail "OpsCrew could not write the deploy user's crontab."
}`;

/**
 * Shell helpers for a recipe's files in the folder `$<dir>`: `put`, which never writes through a
 * symbolic link; `sums_ok`, whether each `<path>:<sha256>` of `$MANIFEST` matches; `stale_files`,
 * the files `find` lists there that `$PATHS` does not name, after `comment`, which says what `find`
 * leaves out.
 */
function recipeFileHelpers(dir: string, find: string, comment: string): string {
  return `put() {
  if [ -L "$1" ]; then fail "$1 is a symbolic link; OpsCrew does not follow it."; fi
  write_file "$1" "$2"
}
sums_ok() {
  for entry in $MANIFEST; do [ "$(sha256sum "$${dir}/\${entry%%:*}" 2>/dev/null | cut -d ' ' -f 1)" = "\${entry#*:}" ] || return 1; done
}
${comment}
stale_files() {
  (cd "$${dir}" && ${find}) | while IFS= read -r f; do
    f=\${f#./}
    case " $PATHS " in *" $f "*) ;; *) printf '%s\\n' "$f" ;; esac
  done
}`;
}

/**
 * Shell helpers of the previews step, which runs as the deploy user: its keys, its crontab
 * ({@link CRON_HELPERS}) and the recipe's files.
 */
const PREVIEW_HELPERS = `${KEY_HELPERS}
${CRON_HELPERS}
${recipeFileHelpers(
  "DIR",
  `find . -type f ! -name '.*' ${RECIPE_LEFT_OUT_FIND}`,
  `# Files in the recipe's folder that the plan does not name: the values, the command's log and its
# dot-files (its lock) aside.`,
)}`;

/** As root on a server the user owns, before the step: cron, which a minimal Debian lacks. */
const CRON_INSTALL = `if ! command -v crontab >/dev/null 2>&1; then
  apt_get update || fail "apt-get update failed, so OpsCrew did not install cron; see ${APT_LOG} on the server."
  apt_get install cron || fail "cron could not be installed; see ${APT_LOG} on the server."
  systemctl enable --now cron.service >/dev/null 2>&1 || fail "OpsCrew could not start cron (systemctl enable --now cron.service)."
fi`;

/**
 * `previews` (feature 022), as the deploy user in the preview environment's app folder
 * `/srv/apps/<app>`: the recipe's files (`file:<path>` parameters, compared by their SHA-256,
 * `bin/opscrew-preview` 0755, the others 0644, files of an earlier recipe removed), `values.env`
 * (0600) from the preview values on stdin, which must have exactly the names the plan lists, the
 * previews' Origin CA certificate and key from stdin in `/srv/edge/tls/<app>` (0700: `origin.pem`
 * 0644, `origin.key` 0600), the preview key's line (`previewKeyLine`; the app's lines, by its
 * forced command or the comment, replaced) and the deploy user's cron line for idle previews
 * (`previewCronLine`, a line of this recipe's replaced). The files reach the server on stdin after
 * the values and the certificate. As root (a server the user owns) cron is installed first when
 * it is missing. Removed (`remove`), the key lines go first, then the cron line; a preview the
 * plan does not list stops it there; then each listed preview goes through
 * `opscrew-preview down <n>`, then the folder and the certificate's. Previews end with their data,
 * so only a plan that deletes data may hold the step.
 */
function previewsScripts(plan: HostPlan, step: HostStep): StepScripts {
  if (plan.purpose !== "setup") throw invalid(step, "purpose");
  if (plan.deleteData !== true) throw invalid(step, "deleteData");
  const app = AppNameSchema.safeParse(plan.app);
  if (!app.success) throw invalid(step, "app");
  const p = params(step, z.object({ runAs: RunAsSchema, repository: RepositoryNameSchema }));
  const shared = {
    DIR: appDirs(app.data).app,
    TLS_DIR: `${EDGE_DIR}/tls/${app.data}`,
    USER_NAME: "deploy",
    COMMAND_FILE: PREVIEW_COMMAND_FILE,
    // The app's preview key lines, by their forced command (whatever the repository is called
    // now) or by this repository's comment (a line not in OpsCrew's form).
    KEY_RE: `command="${previewCommand(app.data)}"|${commentRe(previewKeyComment(p.repository, app.data))}`,
    CRON_RE: `[[:space:]]${previewCommand(app.data)} gc$`,
  };
  if (step.params.remove === true) {
    const { numbers } = params(step, z.object({ numbers: words(PreviewNumberSchema) }));
    return scripts({
      name: "previews.remove",
      params: { ...shared, NUMBERS: numbers.join(" ") },
      helpers: `${PREVIEW_HELPERS}
# The previews on the server that this plan does not list (started after it was made).
unlisted() {
  for p in "$DIR"-pr-*; do
    n=\${p#"$DIR"-pr-}
    case "$n" in ''|0*|*[!0-9]*) continue ;; esac
    if [ ! -d "$p" ] || [ -L "$p" ]; then continue; fi
    case " $NUMBERS " in *" $n "*) ;; *) printf 'pr-%s\\n' "$n" ;; esac
  done
}`,
      verify: `  k=$(keys_file)
  [ ! -f "$k" ] || ! grep -qE "$KEY_RE" "$k" || return 1
  read_tab || return 1
  [ "$(cron_count)" = 0 ] || return 1
  [ ! -e "$DIR" ] && [ ! -L "$DIR" ] || return 1
  [ ! -e "$TLS_DIR" ] && [ ! -L "$TLS_DIR" ] || return 1
  [ -z "$(unlisted)" ] || return 1
  for n in $NUMBERS; do [ ! -e "$DIR-pr-$n" ] && [ ! -L "$DIR-pr-$n" ] || return 1; done`,
      apply: `k=$(keys_file)
if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
# The key goes first, so no new request arrives, then the hourly cleanup.
if [ -f "$k" ] && grep -qE "$KEY_RE" "$k"; then
  read_others "$k"
  if [ -n "$others" ]; then printf '%s\\n' "$others"; fi | write_file "$k" 0600
fi
read_tab || fail "OpsCrew could not read the deploy user's crontab, so it did not remove the cleanup of idle previews."
if [ "$(cron_count)" != 0 ]; then drop_cron; fi
# A preview this plan does not list started after it was made: its data was never approved for
# removal, so nothing more goes. No new preview can start now.
late=$(unlisted)
if [ -n "$late" ]; then
  fail "A preview started after this plan was made ($(printf '%s' "$late" | tr '\\n' ' ')), so OpsCrew removed only the preview key and the cleanup. Make the plan again."
fi
# Each preview with its data, through the recipe's command as the deploy key runs it.
for n in $NUMBERS; do
  if [ -x "$DIR/$COMMAND_FILE" ]; then
    out=$("$DIR/$COMMAND_FILE" down "$n" </dev/null 2>&1) || fail "OpsCrew could not remove the preview pr-$n ($(printf '%s\\n' "$out" | tail -n 1))."
  elif [ -e "$DIR-pr-$n" ]; then
    fail "The preview pr-$n is still on the server, and the command that removes it ($DIR/$COMMAND_FILE) is gone."
  fi
done
# Then the recipe, its values included, and the previews' certificate.
rm -rf "$DIR" "$TLS_DIR"`,
      failed: "The previews, their recipe, certificate, key or cleanup are still on the server.",
      asDeploy: true,
      doing: "removing the previews",
      timeoutMs: (5 + 11 * numbers.length) * MINUTE,
    });
  }
  const q = params(
    step,
    z.object({
      publicKey: BareKeySchema,
      valueNames: words(EnvNameSchema),
      basicAuth: z.boolean().optional(),
      tlsMode: z.enum(["origin-ca", "dnssrv-acme"]).optional(),
      ...RewriteParams.shape,
    }),
  );
  const files = addonFiles(step, RECIPE_FILE_RULES);
  const paths = files.map(([path]) => path);
  const hasBasicAuth = q.basicAuth === true;
  const externalTls = q.tlsMode === "dnssrv-acme";
  return scripts({
    name: "previews",
    params: {
      ...shared,
      LINE: previewKeyLine(q.publicKey, p.repository, app.data),
      CRON_LINE: previewCronLine(app.data),
      VALUE_NAMES: q.valueNames.join(" "),
      PATHS: paths.join(" "),
      DIRS: stackDirs(paths).join(" "),
      MANIFEST: files.map(([path, content]) => `${path}:${sha256Hex(content)}`).join(" "),
    },
    helpers: PREVIEW_HELPERS,
    verify: `  [ -d "$DIR" ] && [ ! -L "$DIR" ] || return 1
  sums_ok || return 1
  [ -z "$(stale_files)" ] || return 1
  [ -x "$DIR/$COMMAND_FILE" ] || return 1
  v="$DIR/values.env"
  [ -f "$v" ] && [ ! -L "$v" ] && [ "$(stat -c %a "$v")" = 600 ] || return 1
  [ -d "$TLS_DIR" ] && [ ! -L "$TLS_DIR" ] || return 1
  [ -s "$TLS_DIR/origin.pem" ] && [ ! -L "$TLS_DIR/origin.pem" ] || return 1
  c="$TLS_DIR/origin.key"
  [ -s "$c" ] && [ ! -L "$c" ] && [ "$(stat -c %a "$c")" = 600 ] || return 1${
    externalTls ? "" : `\n  [ ! -d "$TLS_DIR/.reload" ] || return 1`
  }${
    hasBasicAuth
      ? `\n  ba="$TLS_DIR/basic-auth.caddy"\n  [ -s "$ba" ] && [ ! -L "$ba" ] && [ "$(stat -c %a "$ba")" = 600 ] || return 1`
      : ""
  }
  k=$(keys_file)
  [ -f "$k" ] && [ ! -L "$k" ] || return 1
  [ "$(grep -cE "$KEY_RE" "$k")" = 1 ] || return 1
  grep -qxF "$LINE" "$k" || return 1
  read_tab || return 1
  [ "$(cron_count)" = 1 ] || return 1
  printf '%s\\n' "$tab" | grep -qxF "$CRON_LINE"`,
    apply: `umask 077
h=$(getent passwd "$USER_NAME" | cut -d: -f6)
if [ -z "$h" ] || [ "$h" = / ]; then fail "The $USER_NAME user has no home directory."; fi
command -v crontab >/dev/null 2>&1 || fail "This server has no crontab command, so OpsCrew cannot add the hourly cleanup of idle previews. Install the cron package, then try again."
# The values first, checked against the names this plan lists before anything is written.
b64=''
IFS= read -r b64 || true
values=$(printf '%s' "$b64" | base64 -d 2>/dev/null) || { b64=''; fail "The preview values did not arrive on standard input, so OpsCrew changed nothing."; }
b64=''
names=$(printf '%s\\n' "$values" | sed -n 's/=.*//p' | tr '\\n' ' ')
if [ "\${names% }" != "$VALUE_NAMES" ]; then
  values=''
  fail "The preview values supplied are not the ones this plan lists, so OpsCrew changed nothing."
fi${
      externalTls
        ? ""
        : `\n# Then the previews' certificate and its key, one line of base64 each.\ncert=''\nkey=''\nIFS= read -r cert || true\nIFS= read -r key || true\ncase "$(printf '%s' "$cert" | base64 -d 2>/dev/null)" in\n  "-----BEGIN CERTIFICATE-----"*) ;;\n  *) values=''; key=''; fail "The previews' certificate did not arrive on standard input, so OpsCrew changed nothing." ;;\nesac\ncase "$(printf '%s' "$key" | base64 -d 2>/dev/null)" in\n  "-----BEGIN "*"PRIVATE KEY-----"*) ;;\n  *) values=''; key=''; fail "The previews' certificate key did not arrive on standard input, so OpsCrew changed nothing." ;;\nesac`
    }${
      hasBasicAuth
        ? `\nba=''\nIFS= read -r ba || true\n[ -n "$ba" ] || { values=''; key=''; fail "The previews' HTTP Basic Auth snippet did not arrive on standard input, so OpsCrew changed nothing."; }`
        : ""
    }
# The recipe's files, one line of base64 each in the order of $PATHS, none of them secret.
if [ -L "$DIR" ]; then fail "$DIR is a symbolic link; OpsCrew does not follow it."; fi
install -d -m 0750 "$DIR"
for d in $DIRS; do
  if [ -L "$DIR/$d" ]; then fail "$DIR/$d is a symbolic link; OpsCrew does not follow it."; fi
  install -d -m 0755 "$DIR/$d"
done
for path in $PATHS; do
  b64=''
  IFS= read -r b64 || true
  [ -n "$b64" ] || fail "The recipe's file $path did not arrive on standard input, so OpsCrew stopped."
  mode=0644
  if [ "$path" = "$COMMAND_FILE" ]; then mode=0755; fi
  printf '%s' "$b64" | base64 -d | put "$DIR/$path" "$mode"
done
sums_ok || fail "The recipe's files on the server are not the planned ones, so OpsCrew stopped."
# Files of an earlier recipe that this one does not have go, and so do folders left empty.
stale_files | while IFS= read -r f; do rm -f "$DIR/$f"; done
find "$DIR" -mindepth 1 -type d -empty -delete
if [ -n "$values" ]; then printf '%s\\n' "$values"; fi | put "$DIR/values.env" 0600
values=''
# The previews' certificate for the edge, which reads it as the deploy user.
if [ -L "$TLS_DIR" ]; then fail "$TLS_DIR is a symbolic link; OpsCrew does not follow it."; fi
install -d -m 0700 "$TLS_DIR"${
      externalTls
        ? `\n[ -s "$TLS_DIR/origin.pem" ] && [ ! -L "$TLS_DIR/origin.pem" ] && [ -s "$TLS_DIR/origin.key" ] && [ ! -L "$TLS_DIR/origin.key" ] || fail "The wildcard certificate in $TLS_DIR was not installed by dnssrv-acme-tls."`
        : `\n# The marker stays until Caddy has loaded the files: while it is there, this step is planned again.\nmkdir -p "$TLS_DIR/.reload"\nprintf '%s' "$cert" | base64 -d | put "$TLS_DIR/origin.pem" 0644\nprintf '%s' "$key" | base64 -d | put "$TLS_DIR/origin.key" 0600\nkey=''\n# The running previews' sites name the same files, so Caddy loads them only when told to.\nif cid=$(docker ps --filter label=com.docker.compose.project=opscrew-edge --filter label=com.docker.compose.service=caddy -q 2>/dev/null) &&\n  { [ -z "$cid" ] || docker exec "$cid" ${CADDY_FORCED_RELOAD} </dev/null >/dev/null 2>&1; }; then\n  rmdir "$TLS_DIR/.reload"\nfi`
    }${
      hasBasicAuth
        ? `\nprintf '%s' "$ba" | base64 -d | put "$TLS_DIR/basic-auth.caddy" 0600\nba=''`
        : `\nrm -f "$TLS_DIR/basic-auth.caddy"`
    }
# The preview key, which can run only the preview command; a line with its comment is replaced.
if [ -L "$h/.ssh" ]; then fail "$h/.ssh is a symbolic link; OpsCrew does not follow it."; fi
install -d -m 0700 "$h/.ssh"
k="$h/.ssh/authorized_keys"
if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
read_others "$k"
{
  if [ -n "$others" ]; then printf '%s\\n' "$others"; fi
  printf '%s\\n' "$LINE"
} | write_file "$k" 0600
# The hourly cleanup of idle previews; a line of this recipe's is replaced.
read_tab || fail "OpsCrew could not read the deploy user's crontab, so it did not add the cleanup of idle previews."
if [ "$(cron_count)" != 1 ] || ! printf '%s\\n' "$tab" | grep -qxF "$CRON_LINE"; then
  rest=$(printf '%s\\n' "$tab" | grep -vE "$CRON_RE") || rest=''
  {
    if [ -n "$rest" ]; then printf '%s\\n' "$rest"; fi
    printf '%s\\n' "$CRON_LINE"
  } | crontab - || fail "OpsCrew could not write the deploy user's crontab."
fi`,
    failed:
      "The preview recipe, its certificate, its key or its cleanup is not on the server as planned.",
    rewrite: q.rewrite === true,
    secrets: {
      names: [
        "previewValues",
        ...(externalTls ? ([] as const) : (["previewTls"] as const)),
        ...(hasBasicAuth ? (["previewBasicAuth"] as const) : []),
      ],
      required: true,
    },
    payload: files.map(([, content]) => `${base64(content)}\n`).join(""),
    asDeploy: true,
    ...(p.runAs === "root" ? { preApply: applyScript("previews.cron", {}, "", CRON_INSTALL) } : {}),
    doing: "installing the preview recipe",
    timeoutMs: 10 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// drills: the app's scheduled restore drills (029 plan.md 19., research R28 and R29, ADR 0034)

/**
 * The recipe's files: by path in {@link DRILL_RECIPE}, each non-empty text without NUL bytes
 * within 64 KiB, the copy's `compose.yaml` among them; never {@link DRILL_VALUES}.
 */
const DRILL_FILE_RULES: FileRules = {
  name: RecipePathSchema,
  text: textUpTo(MAX_RECIPE_FILE_BYTES),
  reserved: new Set([DRILL_VALUES]),
  required: "compose.yaml",
};

/** Shell helpers of the drills step, which runs as the deploy user: its crontab and its files. */
const DRILL_HELPERS = `${CRON_HELPERS}
${recipeFileHelpers(
  "RECIPE",
  DRILL_FIND,
  "# Files of the recipe's folder that the plan does not name, the values and dot-files aside.",
)}`;

/**
 * `drills`, the app's scheduled restore drills, which delete their copy each run, so only a plan
 * that deletes data may hold the step: as the deploy user in the app's folder `/srv/apps/<app>`,
 * the recipe's files in {@link DRILL_RECIPE} (`file:<path>` parameters, compared by their SHA-256;
 * `*.env` 0600, the others 0644; files of an earlier recipe removed), its {@link DRILL_VALUES}
 * (0600) from the values on stdin, whose SHA-256 must be `valuesSha256`, and the deploy user's
 * line ({@link drillCronLine}; a line with the app's tag is replaced). The files reach the server
 * on stdin after the values. As root, before it, cron is installed when it is missing. Removed
 * (`remove`, also by a teardown, which may keep the app's data), as root: the line goes first, a
 * running drill holds the app's lock until it is done, then the recipe, `.drill/`, the Compose
 * project `<app>-drill` with its volumes and `/srv/data/<app>-drill`.
 *
 * With `runAs: "login"` (a server OpsCrew created, whose login is the deploy user, with no root)
 * every script runs as that login: the install makes the app's folder when the first deploy has
 * not yet, and installs no cron (the servers OpsCrew creates have it); the removal reads and
 * writes the login's own crontab, and removes `/srv/data/<app>-drill`, whose files belong to the
 * copy's containers' users, as a drill removes it: in a container of the pinned `image` that
 * Docker runs as root with no network, which the deploy user can already do through the docker
 * group. That folder is built only from the app's name and the fixed `-drill`.
 */
function drillsScripts(plan: HostPlan, step: HostStep): StepScripts {
  const p = params(step, z.object({ app: AppNameSchema, runAs: RunAsSchema.optional() }));
  if (p.app !== plan.app) throw invalid(step, "app");
  const login = p.runAs === "login";
  const dir = appDirs(p.app).app;
  const project = drillProject(p.app);
  const shared = {
    DIR: dir,
    RECIPE: `${dir}/${DRILL_RECIPE}`,
    CRON_RE: `${drillScheduleTag(p.app)}$`,
    RUN_AS: login ? "login" : "root",
  };
  if (step.params.remove === true) {
    const { image, storageRoot } = params(
      step,
      z.strictObject({
        app: AppNameSchema,
        remove: z.literal(true),
        runAs: RunAsSchema.optional(),
        image: z.string().regex(PINNED_IMAGE_RE).optional(),
        storageRoot: z
          .string()
          .regex(/^\/[a-zA-Z0-9._/-]+$/)
          .refine((v) => !v.split("/").includes(".."))
          .optional(),
      }),
    );
    const removeProject =
      storageRoot !== undefined
        ? { name: `${p.app}-storage-drill`, data: `${storageRoot}/.drill` }
        : project;
    // The login's removal needs the pinned image; root's has none.
    if (login !== (image !== undefined)) throw invalid(step, "image");
    if (plan.purpose === "undo") throw invalid(step, "purpose");
    if (plan.purpose === "setup" && plan.deleteData !== true) throw invalid(step, "deleteData");
    // As the login, the copy's data goes as the drill removes it: through Docker, as root there.
    const data: { lines: string; params: Record<string, string> } =
      image === undefined
        ? {
            lines: `if [ -L "$DATA" ]; then rm -f "$DATA"
elif [ -d "$DATA" ]; then
  find "$DATA" -xdev -mindepth 1 -delete
  rmdir "$DATA" || fail "OpsCrew could not remove $DATA completely."
fi`,
            params: {},
          }
        : {
            lines: `if [ -L "$DATA" ]; then rm -f "$DATA"
elif [ -d "$DATA" ]; then
  docker run --rm --network none --user 0:0 --entrypoint rm -v "$DATA_ROOT:/d" "$IMAGE" -rf "/d/$DATA_NAME" >/dev/null 2>&1 || fail "OpsCrew could not remove $DATA completely."
fi`,
            params: {
              DATA_ROOT:
                storageRoot ?? removeProject.data.slice(0, removeProject.data.lastIndexOf("/")),
              DATA_NAME: storageRoot !== undefined ? ".drill" : removeProject.name,
              IMAGE: image,
            },
          };
    return scripts({
      name: "drills.remove",
      params: {
        ...shared,
        DRILLS: `${dir}/${DRILL_DIR}`,
        LOCK: `${dir}/.start.lock`,
        PROJECT: removeProject.name,
        DATA: removeProject.data,
        ...data.params,
      },
      helpers: `${PROJECT_HELPERS}
${CRON_HELPERS}
# The deploy user's crontab: the login's own, or read as root (a server without the deploy user
# has none).
read_schedule() {
  tab=''
  if [ "$RUN_AS" = login ]; then read_tab
  elif getent passwd deploy >/dev/null; then read_tab -u deploy; fi
}
drop_schedule() {
  if [ "$RUN_AS" = login ]; then drop_cron; else drop_cron -u deploy; fi
}
gone() { [ ! -e "$1" ] && [ ! -L "$1" ]; }`,
      verify: `  read_schedule || return 1
  [ "$(cron_count)" = 0 ] || return 1
  gone "$RECIPE" && gone "$DRILLS" && gone "$DATA" || return 1
  project_gone "$PROJECT" true`,
      apply: `if [ -L "$DIR" ]; then fail "$DIR is a symbolic link; OpsCrew does not follow it."; fi
# The line goes first, so no drill starts; other apps' lines stay.
read_schedule || fail "OpsCrew could not read the deploy user's crontab, so it did not remove the scheduled restore drills."
if [ "$(cron_count)" != 0 ]; then drop_schedule; fi
# A drill that runs holds the app's lock (${DRILL_LIMIT_SECONDS / 60} minutes at most) and removes its copy itself.
if [ -f "$LOCK" ] && [ ! -L "$LOCK" ] && command -v flock >/dev/null 2>&1; then
  flock -w 2400 "$LOCK" true || fail "A deploy, a snapshot or a drill of the app held its lock for 40 minutes, so OpsCrew removed only the drills' line in the crontab. Run the command again."
fi
remove_project "$PROJECT" "" "" true
project_gone "$PROJECT" true || fail "Some containers or volumes of the drill's copy ($PROJECT) could not be removed."
rm -rf "$RECIPE" "$DRILLS"
${data.lines}
gone "$DATA" || fail "OpsCrew could not remove $DATA completely."`,
      failed:
        "The scheduled restore drills, their recipe or a drill's copy are still on the server.",
      doing: "removing the scheduled restore drills",
      timeoutMs: 45 * MINUTE,
    });
  }
  if (plan.purpose !== "setup") throw invalid(step, "purpose");
  if (plan.deleteData !== true) throw invalid(step, "deleteData");
  const q = params(step, z.object({ valuesSha256: z.string().regex(/^[0-9a-f]{64}$/) }));
  const files = addonFiles(step, DRILL_FILE_RULES);
  if (!files.some(([path]) => path === DRILL_SCHEDULE_FILE)) throw invalid(step, "schedule");
  const paths = files.map(([path]) => path);
  return scripts({
    name: "drills",
    params: {
      ...shared,
      CRON_LINE: drillCronLine(p.app),
      VALUES_SHA256: q.valuesSha256,
      PATHS: paths.join(" "),
      DIRS: stackDirs(paths).join(" "),
      MANIFEST: files.map(([path, content]) => `${path}:${sha256Hex(content)}`).join(" "),
    },
    helpers: DRILL_HELPERS,
    verify: `  [ -d "$RECIPE" ] && [ ! -L "$RECIPE" ] || return 1
  sums_ok || return 1
  [ -z "$(stale_files)" ] || return 1
  v="$RECIPE/${DRILL_VALUES}"
  [ -f "$v" ] && [ ! -L "$v" ] && [ "$(stat -c %a "$v")" = 600 ] || return 1
  [ "$(sha256sum "$v" | cut -d ' ' -f 1)" = "$VALUES_SHA256" ] || return 1
  read_tab || return 1
  [ "$(cron_count)" = 1 ] || return 1
  printf '%s\\n' "$tab" | grep -qxF "$CRON_LINE"`,
    apply: `umask 077
command -v crontab >/dev/null 2>&1 || fail "This server has no crontab command, so OpsCrew cannot schedule the restore drills. Install the cron package, then try again."
# As the login, the app's folder is made when the first deploy has not made it yet.
if [ "$RUN_AS" = login ] && [ ! -e "$DIR" ] && [ ! -L "$DIR" ]; then install -d -m 0755 "$DIR"; fi
if [ ! -d "$DIR" ] || [ -L "$DIR" ]; then fail "$DIR is not the app's folder, so OpsCrew did not set up its restore drills."; fi
# The values first, checked against the SHA-256 this plan names before anything is written.
values=''
IFS= read -r values || true
if [ "$(printf '%s' "$values" | base64 -d 2>/dev/null | sha256sum | cut -d ' ' -f 1)" != "$VALUES_SHA256" ]; then
  values=''
  fail "The drill's values supplied (.env.preview's) are not the ones this plan names, so OpsCrew changed nothing."
fi
# The recipe's files, one line of base64 each in the order of $PATHS, none of them secret.
if [ -L "$RECIPE" ]; then values=''; fail "$RECIPE is a symbolic link; OpsCrew does not follow it."; fi
install -d -m 0700 "$RECIPE"
for d in $DIRS; do
  if [ -L "$RECIPE/$d" ]; then values=''; fail "$RECIPE/$d is a symbolic link; OpsCrew does not follow it."; fi
  install -d -m 0755 "$RECIPE/$d"
done
for path in $PATHS; do
  b64=''
  IFS= read -r b64 || true
  [ -n "$b64" ] || { values=''; fail "The drill's file $path did not arrive on standard input, so OpsCrew stopped."; }
  mode=0644
  case "$path" in *.env) mode=0600 ;; esac
  printf '%s' "$b64" | base64 -d | put "$RECIPE/$path" "$mode"
done
sums_ok || { values=''; fail "The drill's files on the server are not the planned ones, so OpsCrew stopped."; }
# Files of an earlier recipe that this one does not have go, and so do folders left empty.
stale_files | while IFS= read -r f; do rm -f "$RECIPE/$f"; done
find "$RECIPE" -mindepth 1 -type d -empty -delete
printf '%s' "$values" | base64 -d | put "$RECIPE/${DRILL_VALUES}" 0600
values=''
# The hourly line; a line with the app's tag is replaced.
read_tab || fail "OpsCrew could not read the deploy user's crontab, so it did not schedule the restore drills."
if [ "$(cron_count)" != 1 ] || ! printf '%s\\n' "$tab" | grep -qxF "$CRON_LINE"; then
  rest=$(printf '%s\\n' "$tab" | grep -vE "$CRON_RE") || rest=''
  {
    if [ -n "$rest" ]; then printf '%s\\n' "$rest"; fi
    printf '%s\\n' "$CRON_LINE"
  } | crontab - || fail "OpsCrew could not write the deploy user's crontab."
fi`,
    failed:
      "The scheduled restore drills, their recipe, their values or their line are not on the server as planned.",
    secrets: { names: ["previewValues"], required: true },
    payload: files.map(([, content]) => `${base64(content)}\n`).join(""),
    asDeploy: true,
    ...(login ? {} : { preApply: applyScript("drills.cron", {}, "", CRON_INSTALL) }),
    doing: "scheduling the restore drills",
    timeoutMs: 5 * MINUTE,
  });
}

// ---------------------------------------------------------------------------------------------
// github-runner: the app's GitHub Actions runner, deploy's systemd user service

/**
 * The runner's system libraries, each the first of its candidates the release offers, as GitHub's
 * `bin/installdependencies.sh` (v2.338.0) picks them. The servers OpsCrew creates get Ubuntu
 * 24.04's at first boot (cloud-init: libicu74, libkrb5-3, liblttng-ust1t64, libssl3t64, zlib1g).
 */
const RUNNER_LIBRARIES = [
  "libkrb5-3",
  "zlib1g",
  "liblttng-ust1t64 liblttng-ust1 liblttng-ust0",
  "libssl3t64 libssl3 libssl1.1 libssl1.0.2 libssl1.0.0",
  "libicu80 libicu79 libicu78 libicu77 libicu76 libicu75 libicu74 libicu73 libicu72 libicu71 libicu70 libicu69 libicu68 libicu67 libicu66 libicu65 libicu63 libicu60 libicu57 libicu55 libicu52",
] as const;

/** `no_links <path…>` stops on a symbolic link, which OpsCrew never follows. */
const NO_LINKS = `no_links() {
  for d in "$@"; do
    if [ -L "$d" ]; then fail "$d is a symbolic link; OpsCrew does not follow it."; fi
  done
}`;

/**
 * Shell helpers of the runner's scripts, which run as deploy. `systemctl --user` reaches deploy's
 * systemd user manager through `XDG_RUNTIME_DIR`, and `UNIT_FILE` is the runner's unit in deploy's
 * home. `quiet <command…>` runs a command with its output kept back, and leaves its last line in
 * `$last` when it fails. `read_token` reads the token from stdin into `RUNNER_TOKEN` (a shell
 * variable, not exported), then gives every later command an empty stdin. `at_least <version>
 * <pinned>` compares two `2.338.0` versions, and `user_manager` waits for deploy's user manager
 * (it starts once deploy lingers).
 */
const RUNNER_HELPERS = `${NO_LINKS}
XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR
UNIT_FILE="$(getent passwd "$USER_NAME" | cut -d: -f6)/.config/systemd/user/$UNIT"
at_least() {
  case "$1" in [0-9]*.[0-9]*.[0-9]*) ;; *) return 1 ;; esac
  [ "$(printf '%s\\n%s\\n' "$1" "$2" | sort -t . -k 1,1n -k 2,2n -k 3,3n | head -n 1)" = "$2" ]
}
quiet() {
  last=''
  if out=$("$@" 2>&1); then return 0; fi
  last=$(printf '%s\\n' "$out" | tail -n 1)
  return 1
}
read_token() {
  RUNNER_TOKEN=''
  IFS= read -r RUNNER_TOKEN || true
  exec </dev/null
  [ -n "$RUNNER_TOKEN" ] || fail "No $1 token arrived on standard input, so OpsCrew did not change the runner."
}
user_manager() {
  i=0
  until systemctl --user show-environment >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -lt 30 ] || fail "deploy's systemd user manager is not running, so OpsCrew did not change the runner."
    sleep 1
  done
}`;

/**
 * Shell comment: how the token reaches `config.sh` without being on any command line (which
 * `/proc/<pid>/cmdline` shows every user).
 */
const TOKEN_ENV_NOTE = `# The token is never on a command line: the runner reads each argument from
# ACTIONS_RUNNER_INPUT_<ARG> and removes the variable once read (CommandSettings.cs), and
# /proc/<pid>/environ is readable only by deploy and root.`;

/**
 * As root, on a server the user owns: the runner's system libraries (no script from the archive
 * runs as root), deploy's lingering, so its services run without a login from boot on, deploy's
 * user manager restarted when it lacks the docker group, and the runners' parent for deploy. The
 * servers OpsCrew creates have them from their first boot.
 */
const RUNNER_ROOT_LIBRARIES = `no_links "$RUNNERS_DIR"
# The runner's system libraries, each the first of its candidates this release offers, as GitHub's
# bin/installdependencies.sh picks them, and curl for the runner's download.
apt_get update || fail "apt-get update failed, so OpsCrew did not install the runner's system libraries; see ${APT_LOG} on the server."
libs=curl
for candidates in ${RUNNER_LIBRARIES.map(shellQuote).join(" ")}; do
  found=''
  for p in $candidates; do
    if apt-cache show "$p" >/dev/null 2>&1; then found=$p; break; fi
  done
  [ -n "$found" ] || fail "This server's release offers none of $candidates, which the GitHub Actions runner needs."
  libs="$libs $found"
done
# shellcheck disable=SC2086 # a list of package names
apt_get install $libs || fail "The runner's system libraries could not be installed; see ${APT_LOG} on the server."`;

/** The rest of {@link RUNNER_ROOT_LIBRARIES}' preparation, the same for every platform's runner. */
const RUNNER_ROOT_SERVICE = `# deploy's services run without a login, from boot on.
loginctl enable-linger "$USER_NAME" || fail "OpsCrew could not let deploy's services run without a login (loginctl enable-linger)."
# deploy's user manager keeps the groups it started with: one started before deploy joined the
# docker group is restarted, so the services it starts have it. Only then, since a restart stops
# every service of deploy's, other runners too.
uid=$(id -u "$USER_NAME")
pid=$(systemctl show -p MainPID --value "user@$uid.service" 2>/dev/null) || pid=0
gid=$(getent group docker | cut -d: -f3)
if [ -n "$gid" ] && [ "\${pid:-0}" != 0 ] &&
  ! awk '$1 == "Groups:" { for (i = 2; i <= NF; i++) print $i }' "/proc/$pid/status" 2>/dev/null | grep -qx "$gid"; then
  systemctl restart "user@$uid.service" || fail "OpsCrew could not restart deploy's systemd user manager (systemctl restart user@$uid.service)."
fi
# The runners' parent, deploy's, as on the servers OpsCrew creates.
install -d -m 0750 -o "$USER_NAME" -g "$USER_NAME" "$RUNNERS_DIR"`;

const RUNNER_ROOT_SETUP = `${RUNNER_ROOT_LIBRARIES}
${RUNNER_ROOT_SERVICE}`;

/**
 * As root, on a server the user owns, after a runner went: deploy's lingering came with the first
 * runner (the server's deploy user is always OpsCrew's own), so it goes with the last one, and so
 * do the runners' parent when OpsCrew made it (`REMOVE_PARENT`, from the host record).
 */
const RUNNER_ROOT_CLEANUP = `no_links "$RUNNERS_DIR"
if [ ! -d "$RUNNERS_DIR" ] || [ -z "$(ls -A "$RUNNERS_DIR")" ]; then
  loginctl disable-linger "$USER_NAME" >/dev/null 2>&1 || true
  if [ "$REMOVE_PARENT" = true ] && [ -d "$RUNNERS_DIR" ]; then rmdir "$RUNNERS_DIR"; fi
fi`;

const RunnerParams = DesiredRunnerSchema.extend({
  app: AppNameSchema,
  user: z.literal("deploy"),
  runAs: RunAsSchema.optional(),
});

/**
 * The app's runner (`params.app`, in `runnerDir(app)`): installed by a setup plan (the app's, or a
 * runner machine's, which holds one per environment), removed by a setup plan without one
 * (`remove: true`), a teardown, or an undo (any app's left behind). It is
 * deploy's systemd user service `runnerUnit(app)` (`Restart=always`), on the servers OpsCrew
 * creates and on those the user owns alike, and every runner command runs as deploy (see
 * `StepScripts.asDeploy`): the pinned archive checked by its SHA-256 and extracted, `config.sh`
 * with the token from stdin, the unit written, enabled and started. Run as root (a server the user
 * owns), the step first installs the runner's system libraries, makes deploy linger and makes
 * `/srv/runners` deploy's; with the last runner, deploy's lingering goes, and `/srv/runners` too
 * when OpsCrew made it (`removeParent`). The servers OpsCrew creates have them from their first
 * boot. A runner already there that is not the planned one
 * (older, another label or repository, or its service stopped) is stopped and loses its
 * registration's local files first, and is installed again over its folder. The label and
 * repository go to OpsCrew's `.opscrew-runner` beside it.
 */
function runnerScripts(plan: HostPlan, step: HostStep): StepScripts {
  const { app } = params(step, z.object({ app: AppNameSchema }));
  // A plan of one app holds that app's runner only; an undo or a runner machine's plan, any app's.
  if (plan.app !== "" && app !== plan.app) throw invalid(step, "app");
  const base = {
    APP: app,
    DIR: runnerDir(app),
    RUNNERS_DIR,
    USER_NAME: "deploy",
    UNIT: runnerUnit(app),
  };
  // The parts only root can do, on a server the user owns.
  const root = (name: string, body: string, extra: ScriptParams = {}) =>
    runAsOf(step) === "root"
      ? applyScript(name, { RUNNERS_DIR, USER_NAME: "deploy", ...extra }, NO_LINKS, body)
      : undefined;
  if (plan.purpose !== "setup" || step.params.remove === true) {
    const p = params(
      step,
      z.object({
        app: AppNameSchema,
        remove: z.literal(true),
        runAs: RunAsSchema.optional(),
        /** OpsCrew made `/srv/runners` (the host record says it was absent): it goes when empty. */
        removeParent: z.boolean().optional(),
      }),
    );
    const cleanup = root("github-runner.remove.root", RUNNER_ROOT_CLEANUP, {
      REMOVE_PARENT: p.removeParent === true,
    });
    return scripts({
      name: "github-runner.remove",
      params: base,
      helpers: RUNNER_HELPERS,
      verify: `  [ ! -e "$DIR" ] && [ ! -L "$DIR" ] && [ ! -e "$UNIT_FILE" ]`,
      apply: `read_token remove
no_links "$RUNNERS_DIR" "$DIR"
# Its service stops first, so no job runs while the runner goes.
if [ -e "$UNIT_FILE" ]; then
  systemctl --user disable --now "$UNIT" >/dev/null 2>&1 || true
  if systemctl --user is-active --quiet "$UNIT"; then fail "The runner's service did not stop (systemctl --user disable --now $UNIT)."; fi
  rm -f "$UNIT_FILE"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi
if [ -d "$DIR" ]; then
  cd "$DIR"
  # A runner that never registered, or that GitHub does not unregister (it no longer knows it, or
  # it is another repository's), still goes from the server; the line below tells the caller,
  # which then deletes the registration through GitHub's API.
  unregistered=false
${TOKEN_ENV_NOTE.replace(/^/gm, "  ")}
  if [ -f .runner ] && ACTIONS_RUNNER_INPUT_TOKEN="$RUNNER_TOKEN" ./config.sh remove >/dev/null 2>&1; then
    unregistered=true
  fi
  echo "runner.unregistered=$unregistered"
  cd /
  rm -rf "$DIR"
fi
unset RUNNER_TOKEN`,
      failed: "The runner's folder or its service's unit is still on the server.",
      runnerToken: "remove",
      asDeploy: true,
      ...(cleanup !== undefined ? { postApply: cleanup } : {}),
      doing: "removing the GitHub Actions runner",
      timeoutMs: 5 * MINUTE,
    });
  }
  const p = params(step, RunnerParams);
  const prepare = root("github-runner.root", RUNNER_ROOT_SETUP);
  const unit = runnerUnitText(app);
  return scripts({
    name: "github-runner",
    params: {
      ...base,
      URL: p.repositoryUrl,
      NAME: p.name,
      LABEL: p.label,
      VERSION: p.version,
      SHA256: p.sha256,
      ARCHIVE_URL: p.url,
      UNIT_B64: base64(unit),
      UNIT_SHA256: sha256Hex(unit),
    },
    helpers: RUNNER_HELPERS,
    verify: `  [ -f "$DIR/.runner" ] || return 1
  [ "$(cat "$DIR/.opscrew-runner" 2>/dev/null)" = "$(printf 'label=%s\\nurl=%s' "$LABEL" "$URL")" ] || return 1
  [ -f "$UNIT_FILE" ] && [ "$(sha256sum "$UNIT_FILE" | cut -d ' ' -f 1)" = "$UNIT_SHA256" ] || return 1
  systemctl --user is-enabled --quiet "$UNIT" || return 1
  systemctl --user is-active --quiet "$UNIT" || return 1
  at_least "$(timeout 30 "$DIR/bin/Runner.Listener" --version </dev/null 2>/dev/null | tail -n 1)" "$VERSION"`,
    // Whether the runners' parent was there before OpsCrew (the host record keeps the first one).
    snapshot: `if [ -e "$DIR/.runner" ]; then echo prev.installed=true; else echo prev.installed=false; fi
if [ -e "$RUNNERS_DIR" ] || [ -L "$RUNNERS_DIR" ]; then echo prev.runners=present; else echo prev.runners=absent; fi`,
    apply: `read_token registration
no_links "$RUNNERS_DIR" "$DIR"
# What root prepared: at first boot on a server OpsCrew creates, or this step's root part on a
# server you own.
[ -d "$RUNNERS_DIR" ] && [ -w "$RUNNERS_DIR" ] ||
  fail "$RUNNERS_DIR is missing or not deploy's, so OpsCrew did not install the runner."
[ -e "/var/lib/systemd/linger/$USER_NAME" ] ||
  fail "deploy's services stop when it logs out (it does not linger), so OpsCrew did not install the runner."
user_manager
# 1. The runner's folder, deploy's only.
install -d -m 0750 "$DIR"
# 2. The pinned archive, checked against its SHA-256 before anything in it runs.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --retry 3 -o "$tmp/runner.tar.gz" "$ARCHIVE_URL" || fail 'The runner could not be downloaded from GitHub.'
printf '%s  %s\\n' "$SHA256" "$tmp/runner.tar.gz" | sha256sum -c - >/dev/null 2>&1 ||
  fail 'The downloaded runner does not match its pinned SHA-256, so OpsCrew did not install it.'
# A runner already here is not the planned one: its service stops, and its registration's local
# files go, so config.sh registers it again (--replace takes its place on GitHub).
systemctl --user stop "$UNIT" >/dev/null 2>&1 || true
cd "$DIR"
rm -f .runner .credentials .credentials_rsaparams .opscrew-runner
# 3. Extracted into its folder.
quiet tar -xzf "$tmp/runner.tar.gz" -C "$DIR" || fail "The runner could not be unpacked ($last)."
# 4. Registered, with the label the deploy job asks for. --replace takes over an old registration
# of the same name (this runner before, or a server set up again).
${TOKEN_ENV_NOTE}
if ! out=$(ACTIONS_RUNNER_INPUT_TOKEN="$RUNNER_TOKEN" ./config.sh --unattended --url "$URL" --name "$NAME" --labels "$LABEL" --work _work --replace 2>&1); then
  fail "The runner could not register with GitHub ($(printf '%s\\n' "$out" | tail -n 1))."
fi
unset RUNNER_TOKEN
# What it was registered with, for the next plan (the runner's .runner holds no labels).
printf 'label=%s\\nurl=%s\\n' "$LABEL" "$URL" | write_file "$DIR/.opscrew-runner" 0644
# 5. deploy's systemd user service, which starts it at boot and again whenever it stops.
install -d -m 0755 "$(dirname "$UNIT_FILE")"
printf '%s' "$UNIT_B64" | base64 -d | write_file "$UNIT_FILE" 0644
quiet systemctl --user daemon-reload || fail "deploy's systemd user manager could not read the runner's unit ($last)."
quiet systemctl --user enable --now "$UNIT" || fail "The runner's service did not start (systemctl --user enable --now $UNIT: $last)."`,
    failed: "The runner is not registered and running.",
    runnerToken: "registration",
    asDeploy: true,
    ...(prepare !== undefined ? { preApply: prepare } : {}),
    doing: "installing the GitHub Actions runner",
    timeoutMs: 15 * MINUTE,
  });
}

/**
 * What every other platform's runner and the jobs OpsCrew renders for it need on the server: git to
 * check out, curl, xz to unpack, and ssh for a runner machine's deploy.
 */
const PLATFORM_RUNNER_PACKAGES = "bash ca-certificates curl git openssh-client xz-utils";

/** Stops, before the platform makes a token, when a tool is missing or git is too old. */
const PLATFORM_RUNNER_TOOLS = `for tool in bash curl git ssh xz; do
  command -v "$tool" >/dev/null 2>&1 ||
    fail "This server has no $tool, which the runner needs, so OpsCrew did not install the runner. Install it as root (apt-get install ${PLATFORM_RUNNER_PACKAGES}), then try again."
done
if [ -n "$MINIMUM_GIT" ]; then
  git_version=$(git --version | sed -n 's/^git version \\([0-9.]*[0-9]\\).*/\\1/p')
  [ "$(printf '%s\\n%s\\n' "$git_version" "$MINIMUM_GIT" | sort -t . -k 1,1n -k 2,2n -k 3,3n | head -n 1)" = "$MINIMUM_GIT" ] ||
    fail "This server has git \${git_version:-of an unknown version}, and the runner needs $MINIMUM_GIT or newer, so OpsCrew did not install it. Use a server with a newer release (Ubuntu 22.04, Debian 12), or set environment.runner to github in the plan."
fi`;

/** Reads what {@link StepScripts.platformRunner}'s `register` returned, never exported. */
const READ_REGISTRATION = `RUNNER_TOKEN=''
RUNNER_ID=''
RUNNER_UUID=''
IFS= read -r RUNNER_TOKEN || true
IFS= read -r RUNNER_ID || true
IFS= read -r RUNNER_UUID || true
exec </dev/null
[ -n "$RUNNER_TOKEN" ] || fail "No runner token arrived on standard input, so OpsCrew did not change the runner."`;

const PlatformRunnerParams = DesiredPlatformRunnerSchema.omit({
  node: true,
  listedIds: true,
}).extend({
  app: AppNameSchema,
  user: z.literal("deploy"),
  runAs: RunAsSchema.optional(),
  nodeVersion: DesiredPlatformRunnerSchema.shape.version.optional(),
  nodeUrl: DesiredPlatformRunnerSchema.shape.node.unwrap().shape.url.optional(),
  nodeSha256: DesiredPlatformRunnerSchema.shape.sha256.optional(),
  /** The registration an earlier install left here, deleted on the platform first. */
  id: z.number().int().positive().optional(),
  rewrite: z.literal(true).optional(),
});

/**
 * The runner of a Git platform other than GitHub (`params.platform`), in the folder, under the
 * user and in the systemd user service {@link runnerScripts} uses for GitHub's: the pinned files,
 * downloaded and checked by their SHA-256 before the platform registers anything, the registration
 * of {@link PLATFORM_RUNNER_KINDS} with what the platform returned while this step runs, then the
 * service. OpsCrew's file in the folder names the platform and repository
 * from the start and the version and label only once it registered, so a stopped install is
 * finished, or removed, by the next run. A removal deletes the registration through the platform's
 * API first, so it never needs the server's copy of the token.
 */
function platformRunnerScripts(plan: HostPlan, step: HostStep): StepScripts {
  const { app } = params(step, z.object({ app: AppNameSchema }));
  if (plan.app !== "" && app !== plan.app) throw invalid(step, "app");
  const base = {
    APP: app,
    DIR: runnerDir(app),
    RUNNERS_DIR,
    USER_NAME: "deploy",
    UNIT: runnerUnit(app),
  };
  // $FETCHED: where the download waits for the apply, in deploy's home, readable by deploy alone.
  const helpers = `${RUNNER_HELPERS}
FETCHED="$(getent passwd "$USER_NAME" | cut -d: -f6)/.cache/opscrew-runner-$APP"`;
  const asRoot = runAsOf(step) === "root";
  if (plan.purpose !== "setup" || step.params.remove === true) {
    const p = params(
      step,
      z.object({
        app: AppNameSchema,
        remove: z.literal(true),
        platform: DesiredPlatformRunnerSchema.shape.platform,
        id: z.number().int().positive().optional(),
        runAs: RunAsSchema.optional(),
        removeParent: z.boolean().optional(),
      }),
    );
    return scripts({
      name: "platform-runner.remove",
      params: base,
      helpers,
      verify: `  [ ! -e "$DIR" ] && [ ! -L "$DIR" ] && [ ! -e "$UNIT_FILE" ]`,
      apply: `exec </dev/null
no_links "$RUNNERS_DIR" "$DIR"
if [ -e "$UNIT_FILE" ]; then
  systemctl --user disable --now "$UNIT" >/dev/null 2>&1 || true
  if systemctl --user is-active --quiet "$UNIT"; then fail "The runner's service did not stop (systemctl --user disable --now $UNIT)."; fi
  rm -f "$UNIT_FILE"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi
rm -rf "$DIR" "$FETCHED"`,
      failed: "The runner's folder or its service's unit is still on the server.",
      platformRunner: { call: "remove", app, ...(p.id === undefined ? {} : { id: p.id }) },
      asDeploy: true,
      ...(asRoot
        ? {
            postApply: applyScript(
              "platform-runner.remove.root",
              { RUNNERS_DIR, USER_NAME: "deploy", REMOVE_PARENT: p.removeParent === true },
              NO_LINKS,
              RUNNER_ROOT_CLEANUP,
            ),
          }
        : {}),
      doing: `removing the ${PLATFORM_RUNNER_KINDS[p.platform].name} runner`,
      timeoutMs: 5 * MINUTE,
    });
  }
  const p = params(step, PlatformRunnerParams);
  const kind = PLATFORM_RUNNER_KINDS[p.platform];
  const unit = platformRunnerUnitText(app, p.platform);
  const tools = { MINIMUM_GIT: kind.minimumGit ?? "" };
  return scripts({
    name: "platform-runner",
    params: {
      ...base,
      PLATFORM: p.platform,
      URL: p.repositoryUrl,
      INSTANCE_URL: p.instanceUrl,
      NAME: p.name,
      LABEL: p.label,
      VERSION: p.version,
      UNIT_B64: base64(unit),
      UNIT_SHA256: sha256Hex(unit),
    },
    helpers: `${helpers}
MARKER="$DIR/${PLATFORM_RUNNER_FILE}"`,
    rewrite: p.rewrite === true,
    verify: `  [ "$(sed '/^id=/d' "$MARKER" 2>/dev/null)" = "$(printf 'platform=%s\\nurl=%s\\nversion=%s\\nlabel=%s' "$PLATFORM" "$URL" "$VERSION" "$LABEL")" ] || return 1
  [ -x "$DIR/runner" ] || return 1
  [ -f "$UNIT_FILE" ] && [ "$(sha256sum "$UNIT_FILE" | cut -d ' ' -f 1)" = "$UNIT_SHA256" ] || return 1
  systemctl --user is-enabled --quiet "$UNIT" || return 1
  systemctl --user is-active --quiet "$UNIT"`,
    snapshot: `if grep -q '^version=' "$MARKER" 2>/dev/null; then echo prev.installed=true; else echo prev.installed=false; fi
if [ -e "$RUNNERS_DIR" ] || [ -L "$RUNNERS_DIR" ]; then echo prev.runners=present; else echo prev.runners=absent; fi`,
    download: applyScript(
      "platform-runner.download",
      {
        APP: app,
        RUNNERS_DIR,
        DIR: runnerDir(app),
        USER_NAME: "deploy",
        UNIT: runnerUnit(app),
        BINARY_URL: p.url,
        SHA256: p.sha256,
        NODE_URL: p.nodeUrl ?? "",
        NODE_SHA256: p.nodeSha256 ?? "",
      },
      `${helpers}
fetch() {
  curl -fsSL --retry 3 -o "$3" "$1" || fail "$4 could not be downloaded from $1."
  printf '%s  %s\\n' "$2" "$3" | sha256sum -c - >/dev/null 2>&1 ||
    fail "The downloaded $4 does not match its pinned SHA-256, so OpsCrew did not install it."
}`,
      `exec </dev/null
umask 077
no_links "$RUNNERS_DIR" "$DIR" "$FETCHED"
[ -d "$RUNNERS_DIR" ] && [ -w "$RUNNERS_DIR" ] ||
  fail "$RUNNERS_DIR is missing or not deploy's, so OpsCrew did not install the runner."
[ -e "/var/lib/systemd/linger/$USER_NAME" ] ||
  fail "deploy's services stop when it logs out (it does not linger), so OpsCrew did not install the runner."
user_manager
# 1. The pinned files, each checked against its SHA-256 before anything in it runs.
rm -rf "$FETCHED"
mkdir -p "$FETCHED"
trap 'rm -rf "$FETCHED"' EXIT
fetch "$BINARY_URL" "$SHA256" "$FETCHED/runner${kind.xz ? ".xz" : ""}" "The runner"
${kind.xz ? `quiet xz -d "$FETCHED/runner.xz" || fail "The runner could not be unpacked ($last)."` : ":"}
if [ -n "$NODE_URL" ]; then
  fetch "$NODE_URL" "$NODE_SHA256" "$FETCHED/node.tar.xz" "Node.js"
  mkdir "$FETCHED/node"
  quiet tar -xJf "$FETCHED/node.tar.xz" -C "$FETCHED/node" --strip-components=1 || fail "Node.js could not be unpacked ($last)."
fi
trap - EXIT`,
    ),
    discard: applyScript(
      "platform-runner.discard",
      base,
      helpers,
      `exec </dev/null
rm -rf "$FETCHED"`,
    ),
    apply: `${READ_REGISTRATION}
umask 077
no_links "$RUNNERS_DIR" "$DIR" "$FETCHED"
trap 'rm -rf "$FETCHED"' EXIT
[ -f "$FETCHED/runner" ] || fail "The runner's downloaded files are gone from $FETCHED, so OpsCrew did not install it."
# 2. A runner already here is not the planned one: its service stops and its registration goes.
# A folder without OpsCrew's file of this kind of runner is an install of another kind.
systemctl --user stop "$UNIT" >/dev/null 2>&1 || true
if [ ! -f "$MARKER" ]; then rm -rf "$DIR"; fi
install -d -m 0750 "$DIR"
cd "$DIR"
rm -rf "$MARKER" runner node ${kind.files.join(" ")}
printf 'platform=%s\\nurl=%s\\n' "$PLATFORM" "$URL" | write_file "$MARKER" 0644
install -d -m 0700 home work
install -m 0755 "$FETCHED/runner" "$DIR/runner"
if [ -d "$FETCHED/node" ]; then mv "$FETCHED/node" "$DIR/node"; fi
# 3. Registered. The token is never on a command line, which every user could read.
${kind.register}
unset RUNNER_TOKEN
# 4. deploy's systemd user service, which starts it at boot and again whenever it stops.
install -d -m 0755 "$(dirname "$UNIT_FILE")"
printf '%s' "$UNIT_B64" | base64 -d | write_file "$UNIT_FILE" 0644
quiet systemctl --user daemon-reload || fail "deploy's systemd user manager could not read the runner's unit ($last)."
quiet systemctl --user enable --now "$UNIT" || fail "The runner's service did not start (systemctl --user enable --now $UNIT: $last)."
# A runner with a configuration it refuses stops at once, and systemd starts it again and again.
sleep 5
systemctl --user is-active --quiet "$UNIT" ||
  fail "The runner's service stopped right after it started; see journalctl --user -u $UNIT as deploy on the server."
# 5. What it is, for the next plan and for its removal.
printf 'platform=%s\\nurl=%s\\nversion=%s\\nlabel=%s\\nid=%s\\n' "$PLATFORM" "$URL" "$VERSION" "$LABEL" "$RUNNER_ID" | write_file "$MARKER" 0644`,
    failed: "The runner is not registered and running.",
    platformRunner: {
      call: "register",
      app,
      name: p.name,
      label: p.label,
      ...(p.id === undefined ? {} : { id: p.id }),
    },
    asDeploy: true,
    preApply: asRoot
      ? applyScript(
          "platform-runner.root",
          { RUNNERS_DIR, USER_NAME: "deploy", ...tools },
          NO_LINKS,
          `no_links "$RUNNERS_DIR"
apt_get update || fail "apt-get update failed, so OpsCrew did not install what the runner needs; see ${APT_LOG} on the server."
apt_get install ${PLATFORM_RUNNER_PACKAGES} || fail "What the runner needs (${PLATFORM_RUNNER_PACKAGES}) could not be installed; see ${APT_LOG} on the server."
${PLATFORM_RUNNER_TOOLS}
${RUNNER_ROOT_SERVICE}`,
        )
      : applyScript("platform-runner.tools", tools, "", PLATFORM_RUNNER_TOOLS),
    doing: `installing the ${kind.name} runner`,
    timeoutMs: 15 * MINUTE,
  });
}

/**
 * Steps that run as the login (the deploy user) on the servers OpsCrew creates (`runAs: "login"`):
 * a second app's deploy key and folders too. The app's deploy secrets too, which are
 * the deploy user's on every server.
 */
const LOGIN_STEPS: ReadonlySet<HostStepId> = new Set([
  "portainer",
  "canary-rollout",
  "tunnel-connector",
  "github-runner",
  "platform-runner",
  "runner-sops",
  "check-key",
  "unlock-key",
  "previews",
  "drills",
  "beszel",
  "alloy",
  "gitea",
  "headscale",
  "deploy-key",
  "app-dirs",
  "deploy-secrets",
]);

/**
 * How a step's scripts run: the Portainer, tunnel connector, runner, check key, previews, drills
 * and add-on steps, and a second app's deploy key and folders, on the servers OpsCrew creates run
 * as the login (the deploy user); everything else as root.
 */
export function runAsOf(step: HostStep): RunAs {
  return LOGIN_STEPS.has(step.id) && step.params.runAs === "login" ? "login" : "root";
}

/** The fixed scripts for one step of a plan; throws INVALID_INPUT on bad parameters. */
export function stepScripts(plan: HostPlan, step: HostStep): StepScripts {
  const id: HostStepId = step.id;
  switch (id) {
    case "package-repair":
      return packageRepairScripts();
    case "docker":
      return plan.purpose === "setup" ? dockerScripts(step) : dockerUndoScripts();
    case "docker-daemon":
      return dockerDaemonScripts(plan.purpose);
    case "fail2ban":
      return fail2banScripts(plan.purpose, step);
    case "deploy-user":
      return deployUserScripts(plan.purpose, step);
    case "deploy-key":
      return step.params.runAs === "login" ? appKeyScripts(step) : deployKeyScripts(step);
    case "sshd":
      // A runner machine's setup plan turns SSH hardening off with the undo's scripts.
      return sshdScripts(step.params.remove === true ? "undo" : plan.purpose, step);
    case "ufw":
      return ufwScripts(plan.purpose, step);
    case "ssh-firewall":
      return sshFirewallScripts(step);
    case "server-firewall":
      return serverFirewallScripts(step);
    case "private-interface":
      return privateInterfaceScripts(step);
    case "web-filter":
      return webFilterScripts(step);
    case "network":
      return networkScripts(plan, step);
    case "network-filter":
      return networkFilterScripts(plan, step);
    case "admin-ports":
      return adminPortsScripts(step);
    case "tailscale-mesh":
      return tailscaleMeshStepScripts(step);
    case "public-ssh":
      return publicSshScripts(step);
    case "grant":
      return grantScripts(plan, step);
    case "unattended-upgrades":
      return upgradesScripts(plan.purpose, step);
    case "sysctl":
      return isTuningStep(step) ? tuningStepScripts(step) : sysctlScripts(plan.purpose, step);
    case "ipv6-forwarding":
      return ipv6ForwardingScripts(plan.purpose);
    case "runtime-dirs":
      return runtimeScripts(plan, step);
    case "app-dirs":
      return appDirsScripts(plan, step);
    case "app-record":
      return appRecordScripts(plan, step);
    case "dns-updater":
      return dnsUpdaterScripts(plan, step);
    case "drills":
      return drillsScripts(plan, step);
    case "data-volume":
      return dataVolumeScripts(step);
    case "data-crypt":
      return dataCryptStepScripts(step);
    case "storage":
      return storageScripts(plan, step);
    case "platform-runner":
      return platformRunnerScripts(plan, step);
    case "github-runner":
      return runnerScripts(plan, step);
    case "runner-sops":
      return runnerSopsScripts(plan, step);
    case "edge":
      return edgeScripts(plan, step);
    case "tunnel-connector":
      return tunnelScripts(plan, step);
    case "portainer":
      return portainerScripts(plan, step);
    case "check-key":
      return checkKeyScripts(step);
    case "unlock-key":
      return unlockKeyScripts(step);
    case "postgres-cold-fence":
      return postgresColdFenceScripts(plan, step);
    case "uptime-report":
      return uptimeReportScripts(plan, step);
    case "dnssrv-acme-tls":
      return dnssrvAcmeTlsStepScripts(step);
    case "previews":
      return previewsScripts(plan, step);
    case "monitoring":
      return monitoringScripts(plan, step);
    case "beszel":
    case "alloy":
      return addonScripts(plan, step, id);
    case "gitea":
      return giteaStepScripts(step);
    case "headscale":
      return headscaleStepScripts(step);
    case "game-agent":
      return step.params.native === true ? nativeAgentScripts(step) : gameAgentStepScripts(step);
    case "game-migrate": {
      const phase = step.params.phase;
      if ((phase === "purge-source" || phase === "discard") && plan.deleteData !== true) {
        throw invalid(step, "deleteData");
      }
      return gameMigrateStepScripts(step);
    }
    case "linuxgsm":
      return linuxGsmStepScripts(step);
    case "steam-login":
      return steamGuardStepScripts(step);
    case "deploy-secrets":
      return deploySecretsStepScripts(step);
    case "mailcow-install":
    case "mailcow-admin":
    case "mailcow-open":
      return mailcowStepScripts(step);
    case "mailcow-snapshots":
    case "mailcow-restore":
      return mailcowDataStepScripts(step);
    case "copy-control":
      return copyControlStepScripts(step);
    case "crash-loop":
      return crashLoopStepScripts(step);
    case "autoscale":
      return autoscaleStepScripts(step);
    case "autoscale-pool":
      return autoscalePoolStepScripts(step);
    case "pool-rehearsal":
      return poolRehearsalStepScripts(step);
    case "pool":
      return step.params.remove === true
        ? poolRemovalStepScripts(step)
        : poolControllerStepScripts(step);
    case "canary-rollout":
      return canaryRolloutStepScripts(step);
  }
}

// ---------------------------------------------------------------------------------------------
// Dead-man switch and host record

export function deadManUnit(step: GuardedStep): string {
  return `opscrew-undo-${step}`;
}

/** Saves the current state, writes the undo script, and schedules it with `systemd-run`. */
export function armScript(
  deadMan: { step: GuardedStep; capture: string; params: ScriptParams },
  seconds: number,
): string {
  const { step, capture } = deadMan;
  const helpers = step === "ufw" ? UFW_HELPERS : "";
  return buildScript(
    `deadman.arm.${step}`,
    { ...deadMan.params, STEP: step, UNIT: deadManUnit(step), DELAY: seconds },
    `${APT_FUNCTIONS}
${helpers}
install -d -m 0700 ${OPSCREW_DIR} ${DEAD_MAN_DIR}
if systemctl is-active --quiet "$UNIT.timer"; then
  # An interrupted run left its undo waiting: put that state back before changing anything.
  sh "${DEAD_MAN_DIR}/$STEP.undo.sh" >/dev/null 2>&1 || true
  systemctl stop "$UNIT.timer" >/dev/null 2>&1 || true
fi
systemctl stop "$UNIT.service" >/dev/null 2>&1 || true
systemctl reset-failed "$UNIT.timer" "$UNIT.service" >/dev/null 2>&1 || true
${capture}
chmod 0700 "${DEAD_MAN_DIR}/$STEP.undo.sh"
# The undo and a cancel take turns with flock on $STEP.lock: the undo marks $STEP.fired, the
# cancel marks $STEP.cancelled. Both marks start out absent.
rm -f "${DEAD_MAN_DIR}/$STEP.fired" "${DEAD_MAN_DIR}/$STEP.cancelled"
systemd-run --quiet --unit="$UNIT" --on-active="\${DELAY}s" --timer-property=AccuracySec=1s /bin/sh "${DEAD_MAN_DIR}/$STEP.undo.sh"
systemctl is-active --quiet "$UNIT.timer" || fail 'OpsCrew could not schedule the automatic undo, so it changed nothing.'
echo armed`,
  );
}

/**
 * Cancels the scheduled undo; prints `cancelled`, or `fired` when it already ran (or started).
 * Stopping the timer cannot stop an undo that has begun, so the cancel and the undo take turns
 * with `flock` on `$STEP.lock`: an undo holding the lock finishes first and leaves `$STEP.fired`;
 * otherwise the cancel leaves `$STEP.cancelled`, and an undo that starts later does nothing.
 * The lock and the cancelled mark stay until the next arm.
 */
export function cancelScript(step: GuardedStep): string {
  const more = { "server-firewall": "networks.prev", "private-interface": "env" };
  const extraPrev = Object.entries(more)
    .filter(([name]) => name === step)
    .map(([, file]) => ` "${DEAD_MAN_DIR}/$STEP.${file}"`)
    .join("");
  return buildScript(
    `deadman.cancel.${step}`,
    { STEP: step, UNIT: deadManUnit(step) },
    `systemctl stop "$UNIT.timer" >/dev/null 2>&1 || true
install -d -m 0700 ${OPSCREW_DIR} ${DEAD_MAN_DIR}
exec 9>"${DEAD_MAN_DIR}/$STEP.lock"
if flock -w 80 9; then
  if [ -e "${DEAD_MAN_DIR}/$STEP.fired" ]; then result=fired
  else
    touch "${DEAD_MAN_DIR}/$STEP.cancelled"
    result=cancelled
  fi
else
  # An undo still holds the lock after 80 seconds: count the change as undone.
  result=fired
fi
rm -f "${DEAD_MAN_DIR}/$STEP.undo.sh" "${DEAD_MAN_DIR}/$STEP.prev"${extraPrev} "${DEAD_MAN_DIR}/$STEP.fired"
echo "$result"`,
  );
}

/** Runs the scheduled undo now and cancels the timer. */
export function triggerScript(step: GuardedStep): string {
  return buildScript(
    `deadman.trigger.${step}`,
    { STEP: step, UNIT: deadManUnit(step) },
    `if [ -f "${DEAD_MAN_DIR}/$STEP.undo.sh" ]; then sh "${DEAD_MAN_DIR}/$STEP.undo.sh"; fi
systemctl stop "$UNIT.timer" >/dev/null 2>&1 || true
rm -f "${DEAD_MAN_DIR}/$STEP".*
echo restored`,
  );
}

/** Reads `/etc/opscrew/host.json`; prints nothing when it does not exist. */
export function readRecordScript(): string {
  return buildScript(
    "record.read",
    { RECORD_PATH },
    `if [ -f "$RECORD_PATH" ]; then cat "$RECORD_PATH"; fi`,
  );
}

/** Writes `/etc/opscrew/host.json` (root only) atomically. `json` has no secrets. */
export function writeRecordScript(json: string): string {
  return buildScript(
    "record.write",
    { RECORD_PATH, RECORD: json },
    `${APT_FUNCTIONS}
install -d -m 0700 ${OPSCREW_DIR}
printf '%s\\n' "$RECORD" | write_file "$RECORD_PATH" 0600`,
  );
}
