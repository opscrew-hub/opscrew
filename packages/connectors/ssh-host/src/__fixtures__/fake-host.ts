/**
 * A fake server for the host adapter's tests: a `RemoteExec` that keeps a model of the server
 * (packages, files, users, sshd, ufw, containers, timers) and answers OpsCrew's fixed scripts by
 * their `# opscrew-host: <name>` header and quoted parameters. Every call is recorded so tests can
 * check which commands ran, what reached stdin, and that each script passes `sh -n`.
 */
import { createPrivateKey, createPublicKey } from "node:crypto";
import {
  type CommandResult,
  IPV6_APPROVED_FILE,
  type RemoteExec,
  type RemoteRunOptions,
} from "@opscrew/contracts";
import { generateAgeIdentity, sha256Hex as sha256 } from "@opscrew/core";
import {
  ADDON_KINDS,
  ALLOY_DESTINATIONS_FILE,
  ALLOY_POSTGRES_HOST_FILE,
  ALLOY_SECRET_FILES,
  addonDir,
  APP_RECORDS_DIR,
  APPS_DIR,
  AUTO_UPGRADES_FILE,
  BACKUP_DIR,
  CHECK_KEY_LINE_RE,
  OLD_CHECK_KEY_LINE_RE,
  DOCKER_DAEMON_JSON,
  DOCKER_DAEMON_JSON_PATH,
  EDGE_DIR,
  EDGE_PROJECT,
  FAIL2BAN_JAIL_PATH,
  GAME_DATA_ENTRIES,
  GRAFANA_ADMIN_CREDENTIAL,
  HASHED_RUNTIME_FILES,
  PORTAINER_DIR,
  PORTAINER_PROJECT,
  PREVIEW_COMMAND_FILE,
  PREVIEW_KEY_LINE_RE,
  READY_FLAG,
  RECORD_PATH,
  type PLATFORM_RUNNER_IDS,
  RUNNERS_DIR,
  RUNTIME_FILE_NAMES,
  runtimeFilePath,
  SHARED_DIRS,
  SSHD_BACKUP,
  SSHD_DROP_IN,
  SSHD_HEADER,
  SYSCTL_FILE,
  TUNNELS_DIR,
  UNLOCK_KEY_LINE_RE,
} from "../constants";
import { COPY_CONTROL_KEY_LINE_RE, COPY_CONTROL_SCRIPT } from "../copy-control";
import {
  DNS_UPDATER_CONFIG_DIR,
  DNS_UPDATER_SCRIPT,
  DNS_UPDATER_SERVICE_UNIT,
  DNS_UPDATER_STATE_DIR,
  DNS_UPDATER_TIMER_UNIT,
} from "../dns-updater";
import { GAME_AGENT_HOST_DIR } from "../game-agent";
import { NETWORK_DROP_IN, networkPort } from "../network";
import { NETWORK_FILTER_SCRIPT_PREFIX, NETWORK_FILTER_UNIT, networkFilterDropInPath } from "../network-filter";
import { EXIT_MARK, SECTION_MARK } from "../parse";
import { PRIVATE_INTERFACE_FILE } from "../private-interface";
import { platformRunnerUnitText } from "../platform-runner";
import { runnerUnitText } from "../runner-unit";
import {
  SERVER_FIREWALL_NETWORKS_FILE,
  SERVER_FIREWALL_RULES,
  SERVER_FIREWALL_SERVICE,
} from "../server-firewall";
import { SSH_FIREWALL_RULES, SSH_FIREWALL_UNIT } from "../ssh-firewall";
import {
  parseTuning,
  TUNING_DIR,
  TUNING_MODULES_FILE,
  TUNING_SYSCTL_FILE,
  TUNING_UNIT_PATH,
  tuningOutcome,
} from "../tuning";
import { type DesiredTuning, isHostTuningKey } from "../tuning-settings";
import {
  UPTIME_REPORT_CONFIG_DIR,
  UPTIME_REPORT_SCRIPT,
  UPTIME_REPORT_SERVICE_UNIT,
  UPTIME_REPORT_STATE_DIR,
  UPTIME_REPORT_TIMER_UNIT,
} from "../uptime-report";
import {
  WEB_FILTER_DROP_IN,
  WEB_FILTER_NFT_DROP_IN,
  WEB_FILTER_SCRIPT,
  WEB_FILTER_UNIT,
  webFilterTable6Hash,
} from "../web-filter";

/** One address family's filter state: OpsCrew's chain (null when absent) and DOCKER-USER. */
export interface FakeWebRules {
  chain: string[] | null;
  /** DOCKER-USER exists. */
  dockerUser: boolean;
  /** Rules of DOCKER-USER, in order, as iptables-save prints them. */
  dockerUserRules: string[];
}

/** OpsCrew's jump for one published port, as iptables-save prints it. */
export function fakeJump(proto: string, port: string | number): string {
  return `-A DOCKER-USER -p ${proto} -m conntrack --ctstate DNAT --ctorigdstport ${port} --ctdir ORIGINAL -j OPSCREW-WEB`;
}

const JUMPS = [fakeJump("tcp", 80), fakeJump("tcp", 443), fakeJump("udp", 443)];

/** The scheduled check's and the preview keys' lines in OpsCrew's form (the deploy-key step keeps them). */
const CHECK_LINE = new RegExp(
  `${CHECK_KEY_LINE_RE}|${OLD_CHECK_KEY_LINE_RE}|${PREVIEW_KEY_LINE_RE}|${COPY_CONTROL_KEY_LINE_RE}|${UNLOCK_KEY_LINE_RE}`,
);

export const OS_PRESETS = {
  "ubuntu-22.04": {
    id: "ubuntu",
    versionId: "22.04",
    openssh: "8.9",
    codename: "jammy",
    pretty: "Ubuntu 22.04.5 LTS",
    idLike: "debian",
  },
  "ubuntu-24.04": {
    id: "ubuntu",
    versionId: "24.04",
    openssh: "9.6",
    codename: "noble",
    pretty: "Ubuntu 24.04.3 LTS",
    idLike: "debian",
  },
  "ubuntu-26.04": {
    id: "ubuntu",
    versionId: "26.04",
    openssh: "10.2",
    codename: "resolute",
    pretty: "Ubuntu 26.04 LTS",
    idLike: "debian",
  },
  "debian-12": {
    id: "debian",
    versionId: "12",
    openssh: "9.2",
    codename: "bookworm",
    pretty: "Debian GNU/Linux 12 (bookworm)",
    idLike: "",
  },
  "debian-13": {
    id: "debian",
    versionId: "13",
    openssh: "10.0",
    codename: "trixie",
    pretty: "Debian GNU/Linux 13 (trixie)",
    idLike: "",
  },
  "ubuntu-20.04": {
    id: "ubuntu",
    versionId: "20.04",
    openssh: "8.2",
    codename: "focal",
    pretty: "Ubuntu 20.04.6 LTS",
    idLike: "debian",
  },
  "linuxmint-22": {
    id: "linuxmint",
    versionId: "22",
    openssh: "9.6",
    codename: "wilma",
    pretty: "Linux Mint 22",
    idLike: "ubuntu debian",
  },
} as const;

export type OsPreset = keyof typeof OS_PRESETS;

export interface FakeListener {
  proto: "tcp" | "udp";
  address: string;
  port: number;
  process: string;
}

export interface FakeContainer {
  name: string;
  project: string;
  ports: string;
  stopped?: boolean;
  networks?: string[];
}

interface UfwRule {
  rule: string;
  comment: string | null;
}

/** A runtime file in an app's folder, with its owner, group and mode. */
export interface FakeFile {
  content: string;
  owner: string;
  group: string;
  mode: string;
  kind?: "link" | "other";
}

/**
 * An app's GitHub Actions runner: registered (`.runner`), its service active, its version, and
 * the label and repository URL it was registered with (`.opscrew-runner`), and whether its unit
 * is an older one OpsCrew wrote (`oldUnit`; otherwise it is `runnerUnitText(app)`).
 */
export interface FakeRunner {
  registered: boolean;
  active: boolean;
  version: string;
  label: string;
  url: string;
  oldUnit?: boolean;
  /** Another Git platform's runner (`.opscrew-platform-runner`), with its id there. */
  platform?: (typeof PLATFORM_RUNNER_IDS)[number];
  id?: string;
}

/** The SHA-256 of `app`'s runner unit on the fake. */
function runnerUnitSha256(app: string, runner: FakeRunner): string {
  if (runner.oldUnit) return sha256("an older unit");
  return sha256(
    runner.platform === undefined ? runnerUnitText(app) : platformRunnerUnitText(app, runner.platform),
  );
}

export interface FakeCall {
  command: string;
  /** What reached the script's stdin (its secrets), with any root path. */
  input?: string;
  /** Script name from the header, or "" for commands that are not OpsCrew scripts. */
  name: string;
  script: string;
  params: Record<string, string>;
  sudo: boolean;
  /** The user a root shell ran the script as (`cd / && runuser -u deploy -- sh -c …`). */
  asUser?: string;
  /** Root through Docker: the image, and the command's whole stdin (the script and its input). */
  docker?: { image: string; stdin: string };
}

/** The `docker` privilege's command (see `dockerRootCommand`). */
const DOCKER_ROOT_RE =
  /^docker run --rm -i --privileged --pid=host --net=host --ipc=host --uts=host (\S+) nsenter -t 1 -m -u -i -n -p -- sh -s$/;

/** The stdin of `sh -s` with its input piped into the script (see `pipedScript`). */
const PIPED_RE = /^printf '%s' ('(?:[^']|'\\'')*') \| \{\n([\s\S]*)\n\} ; exit \$\?\n$/;

/** The public key `wg pubkey` prints for a private key (both base64); "" for no key. */
export function wgPublicKey(privateKey: string): string {
  const raw = Buffer.from(privateKey.trim(), "base64");
  if (raw.length !== 32) return "";
  // X25519's PKCS #8 header, then the 32 bytes of the key.
  const der = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), raw]);
  const key = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
  return Buffer.from(key.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
}

/** One of OpsCrew's WireGuard interfaces: its unit, its address and its peers (public keys). */
export interface FakeWireGuard {
  enabled: boolean;
  active: boolean;
  address: string;
  peers: string[];
}

/** One of OpsCrew's network filters: its unit instance, the jump to its chain and the chain's rules. */
export interface FakeNetworkFilter {
  enabled: boolean;
  active: boolean;
  jump: boolean;
  /** The chain's rules as `iptables -S` prints them (`-A OPSCREW-<if> ...`). */
  rules: string[];
}

/** The rules a network filter's script installs (the lines of its `rules` function). */
function filterRules(script: string): string[] {
  const match = /cat <<'OPSCREW_RULES'\n([\s\S]*?)\nOPSCREW_RULES/.exec(script);
  return (match?.[1] ?? "").split("\n").filter(Boolean);
}

export interface FakeHostOptions {
  os?: OsPreset;
  arch?: "amd64" | "arm64" | "armhf";
  login?: string;
  sudo?: "nopasswd" | "password" | "none";
}

const MACHINE = { amd64: "x86_64", arm64: "aarch64", armhf: "armv7l" } as const;

/** Reverses `shellQuote`: the text between the outer quotes, with `'\''` turned back into `'`. */
function unquote(quoted: string): string {
  if (!quoted.startsWith("'") || !quoted.endsWith("'")) throw new Error(`not quoted: ${quoted}`);
  return quoted.slice(1, -1).replaceAll("'\\''", "'");
}

export function scriptParams(script: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const line of script.split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=('(?:[^']|'\\'')*')$/.exec(line);
    if (match?.[1] && match[2]) params[match[1]] = unquote(match[2]);
  }
  return params;
}

/** Sections as the inspection scripts print them: each under its mark, with its exit code. */
function sectionsOutput(sections: readonly (readonly [string, string, number])[]): string {
  return sections
    .map(([name, text, exit]) => `\n${SECTION_MARK}${name}\n${text}\n${EXIT_MARK}${exit}`)
    .join("\n");
}

function result(stdout = "", exitCode = 0, stderr = ""): CommandResult {
  return { exitCode, stdout, stderr };
}

function fail(message: string, code = 3): CommandResult {
  return result("", code, `opscrew: ${message}\n`);
}

export class FakeHost implements RemoteExec {
  readonly host = "203.0.113.10";
  readonly calls: FakeCall[] = [];

  // identity and platform
  login: string;
  sudo: "nopasswd" | "password" | "none";
  os: { id: string; versionId: string; codename: string; pretty: string; idLike: string; openssh: string };
  arch: string;
  systemd = true;
  flock = true;
  /** `ip -o addr show scope global` lines (a home server behind NAT by default). */
  addresses = [
    "2: eth0    inet 192.168.1.20/24 brd 192.168.1.255 scope global dynamic eth0\\       valid_lft 86000sec preferred_lft 86000sec",
    "3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever",
  ];
  memoryBytes = 4 * 1024 ** 3;
  diskFreeBytes = 60 * 1024 ** 3;

  // sshd: the main config, an optional drop-in read before OpsCrew's, and the include line
  sshdBase = {
    port: [22],
    passwordAuthentication: true,
    kbdInteractiveAuthentication: false,
    permitRootLogin: "yes",
    authenticationMethods: "any",
    allowUsers: [] as string[],
    allowGroups: [] as string[],
    allowTcpForwarding: "yes",
    authorizedKeysCommand: "none",
  };
  sshdIncludesDropIns = true;
  sshdEarlierDropIn: Record<string, string> | null = null;
  sshdTestFails = false;
  sshdReloads = 0;

  files = new Map<string, string>();
  packages = new Map<string, string>([
    ["curl", "8.5.0-2ubuntu10"],
    ["unattended-upgrades", "2.9.1"],
  ]);
  /** The distribution's own 20auto-upgrades (Ubuntu turns automatic updates on by default). */
  distroAutoUpgrades = false;
  snapDocker = false;
  /** A docker binary that no package installed (manual or static install). */
  strayDocker = false;
  dockerRunning = false;
  /** Major version Docker's repository offers. */
  dockerRepoMajor = 29;
  ufwActive = false;
  /** Docker's firewall backend (`docker info` FirewallBackend.Driver) and its IPv6 filtering. */
  dockerFirewall: "iptables" | "nftables" = "iptables";
  /** OpsCrew's web filter unit. */
  webFilterUnit = { enabled: false, active: false };
  web4: FakeWebRules = { chain: null, dockerUser: false, dockerUserRules: [] };
  /** The SHA-256 `table6_hash` prints for OpsCrew's IPv6 table, null when there is none. */
  web6: string | null = null;
  webFilterLog: string[] = [];
  ufwRules: UfwRule[] = [];
  ufwLog: string[] = [];
  firewalld = false;
  nftablesService = false;
  /** OpsCrew's SSH connection (`$SSH_CONNECTION`): its address and the port it reaches. */
  sshClient: { address: string; port: number } | null = { address: "198.51.100.20", port: 22 };
  /** The `nft` command is installed. */
  nftInstalled = true;
  /** OpsCrew's nftables table `inet opscrew` as `nft_table` prints it, and its unit's state. */
  sshFirewall: { table: string | null; enabled: boolean } = { table: null, enabled: false };
  /** The address updater's instances whose timer is enabled and active, by app. */
  dnsUpdaterTimers = new Set<string>();
  /** The error code the updater's next run records instead of a success. */
  dnsUpdaterRunError: string | undefined = undefined;
  /** The address updater's files whose `stat -c '%a %U'` differs from what OpsCrew writes, by path. */
  updaterModes = new Map<string, string>();
  /** The uptime report's instances whose timer is enabled and active. */
  uptimeReportTimers = new Set<string>();
  iptables = "";
  ip6tables = "";
  nft = "";
  listeners: FakeListener[] = [
    { proto: "tcp", address: "0.0.0.0", port: 22, process: "sshd" },
    { proto: "tcp", address: "[::]", port: 22, process: "sshd" },
    { proto: "udp", address: "127.0.0.53%lo", port: 53, process: "systemd-resolve" },
    { proto: "udp", address: "0.0.0.0", port: 68, process: "systemd-network" },
  ];
  containers: FakeContainer[] = [];
  volumes = new Map<string, number>();
  /** Directory services on the nsswitch passwd line (sss, ldap, ...). */
  nssSources: string[] = [];
  /** Directory PAM modules in use (pam_sss, ...). */
  pamModules: string[] = [];
  dpkgInterrupted = false;
  /** dockerd flags in its systemd unit. */
  dockerdFlags: string[] = [];
  swarm = false;
  swarmStacks: string[] = [];
  swarmStacksFailed = false;
  /** /etc/default/ufw policies. */
  ufwDefaults = { incoming: "deny", outgoing: "allow", routed: "deny" };
  ufwIpv6 = "yes";
  users = new Map<string, { uid: number; password: boolean; keys: string[]; groups: string[] }>();
  dirs = new Map<string, { owner: string; group: string; mode: string; entries: number }>();
  /** Each app's files in /srv/apps/<app> by name (the deploy workflow's copies). */
  appFiles = new Map<string, Map<string, FakeFile>>();
  /** The kernel's live settings (`sysctl -n`), the distribution's default first. */
  sysctl = new Map<string, number>([["vm.max_map_count", 65530]]);
  /** An IPv6 route to the internet, and IPv6 forwarding on. */
  ipv6 = { route: false, forwarding: false };
  /** The live values of the settings OpsCrew tunes, a distribution's defaults (feature 106). */
  tuned = new Map<string, string>([
    ["vm.overcommit_memory", "0"],
    ["vm.swappiness", "60"],
    ["transparent-hugepages", "always"],
    ["net.core.rmem_max", "212992"],
    ["net.core.wmem_max", "212992"],
    ["net.core.netdev_max_backlog", "1000"],
    ["net.core.somaxconn", "4096"],
    ["net.ipv4.tcp_max_syn_backlog", "512"],
    ["net.core.default_qdisc", "fq_codel"],
    ["net.ipv4.tcp_congestion_control", "cubic"],
  ]);
  /** Docker networks by name (the edge's network). */
  networks = new Set<string>();
  /** The edge's kamal-proxy services, by app (a deploy registers its app). */
  proxyServices = new Set<string>();
  /** `docker compose … up -d kamal-proxy` of the shared edge fails. */
  edgeUpFails = false;
  /**
   * The login is in the docker group with Docker running: without root or passwordless sudo, the
   * privilege probe says `docker`, and Docker root commands run as root.
   */
  dockerAccess = false;
  /** OpsCrew's WireGuard interfaces, by name. */
  wireguard = new Map<string, FakeWireGuard>();
  /** What the network steps did, in order (never a key). */
  wireguardLog: string[] = [];
  /** OpsCrew's network filters, by interface: the unit instance, the jump and the chain's rules. */
  networkFilters = new Map<string, FakeNetworkFilter>();
  /** Device logins in the apps' databases, by `<project>/<service>/<login>`: their access state. */
  databaseLogins = new Map<string, string>();
  /** What the grant steps did, in order (never a password). */
  grantLog: string[] = [];
  /** `ip -4 route show` lines besides the WireGuard interfaces' own routes. */
  routes = [
    "default via 192.168.1.1 dev eth0 proto dhcp src 192.168.1.20 metric 100",
    "172.17.0.0/16 dev docker0 proto kernel scope link src 172.17.0.1 linkdown",
    "192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.20 metric 100",
  ];
  /** `uname -r`, `uname -v` and /proc/version_signature: Ubuntu 24.04's own kernel by default. */
  kernel = [
    "6.8.0-90-generic",
    "#91-Ubuntu SMP PREEMPT_DYNAMIC Tue Nov 18 14:14:30 UTC 2025",
    "Ubuntu 6.8.0-90.91-generic 6.8.12",
  ];
  /** The `flags` of /proc/cpuinfo (x86 only; AVX by default). */
  cpuFlags = "fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov sse sse2 ssse3 sse4_1 sse4_2 avx avx2";
  portainerAdmin = false;
  /** `systemctl is-enabled unattended-upgrades`. */
  upgradesServiceEnabled = true;
  fail2banActive = false;
  /** The user's own fail2ban sshd jail (without OpsCrew's jail file). */
  fail2banOwnJail = false;
  dockerRestarts = 0;
  dockerReloads = 0;
  tunnelRecreates = 0;
  /** The crontab command is there (cron is installed). */
  cron = true;
  /** The deploy user's crontab, line by line; null when it has none. */
  crontab: string[] | null = null;
  /** The previews `opscrew-preview down` removed, as `<app> <n>`, in order. */
  previewDowns: string[] = [];
  /** Pending dead-man switches: step -> restore. */
  timers = new Map<string, () => void>();
  armedSeconds: number[] = [];
  /** Addresses on the provider's private network by the interface's MAC address (feature 126). */
  privateInterfaces = new Map<string, string | null>();
  /** The server's own firewall (`firewallCheck: "server"`, issue #62). */
  serverFirewall: { table: string | null; unitInstalled: boolean; reloads: number } = {
    table: null,
    unitInstalled: true,
    reloads: 0,
  };

  /** Each app's GitHub Actions runner in /srv/runners/<app>, by app. */
  runners = new Map<string, FakeRunner>();
  /** Each app's runner `.sops/` state (`age.key`, `age.pub`, `sops` SHA-256), by app. */
  runnerSops = new Map<
    string,
    { identity: string; recipient: string; keyMode: string; sopsSha256: string }
  >();
  /** Each app's other runner keys in `.sops/` (feature 127); `given`: the base64 by `<tool> <id>`. */
  runnerKeys = new Map<
    string,
    {
      gpg?: { fingerprint: string; email: string; publicKey: string };
      given: Map<string, string>;
    }
  >();
  /** The server has the program `gpg`. */
  gpg = true;
  /** What the runners' `config.sh` did with GitHub, in order (never a token). */
  runnerLog: string[] = [];
  /** `config.sh remove` fails (GitHub no longer knows the runner). */
  unregisterFails = false;
  /**
   * The runner's root parts: its system libraries, deploy's lingering and /srv/runners for deploy
   * (the first boot of a server OpsCrew creates, or the step's root part on a server the user owns).
   */
  runnerPrepared = false;
  /** Folders the add-on steps made (their data folders, and the add-on's own folder). */
  madeDirs = new Set<string>();
  /** How often each add-on's or the monitoring stack's Compose project was brought up. */
  addonUps = new Map<string, number>();
  /** Owner, group and mode (`stat -c '%u:%g:%a'`) of the files a step set them for. */
  fileModes = new Map<string, string>();

  // failure injection
  /** Script names that exit non-zero (with an `opscrew:` message). */
  failScripts = new Map<string, string>();
  /** Calls (by script name) on which the connection drops; removed after it fires once. */
  dropOn = new Set<string>();
  /** The dead-man fires before OpsCrew can cancel it. */
  fireBeforeCancel = false;
  /** The apply of this script echoes its stdin to stderr and fails (a misbehaving server). */
  echoStdinOn: string | null = null;

  constructor(options: FakeHostOptions = {}) {
    this.os = { ...OS_PRESETS[options.os ?? "ubuntu-24.04"] };
    this.arch = options.arch ?? "amd64";
    this.login = options.login ?? "root";
    this.sudo = options.sudo ?? "nopasswd";
    // Ubuntu ships ufw (inactive); Debian does not.
    if (this.os.id === "ubuntu") this.packages.set("ufw", "0.36.2");
    this.users.set("root", { uid: 0, password: true, keys: ["ssh-ed25519 AAAAadmin admin@laptop"], groups: ["root"] });
    if (this.login !== "root") {
      this.users.set(this.login, {
        uid: 1000,
        password: true,
        keys: ["ssh-ed25519 AAAAadmin admin@laptop"],
        groups: [this.login, "sudo"],
      });
    }
  }

  /** Scripts that ran, by name, in order. */
  names(): string[] {
    return this.calls.map((call) => call.name);
  }

  /** Every script text this fake has seen. */
  scripts(): string[] {
    return [...new Set(this.calls.map((call) => call.script))];
  }

  /**
   * Answers `command` from the model. A stopped `signal` rejects as a real command would, and
   * `onLine` gets the answer's lines one by one, stdout's first.
   */
  async run(command: string, options: RemoteRunOptions = {}): Promise<CommandResult> {
    const { onLine, signal } = options;
    signal?.throwIfAborted();
    const answer = await this.answer(command, options);
    if (onLine !== undefined) {
      for (const stream of ["stdout", "stderr"] as const) {
        const lines = answer[stream].split("\n");
        if (lines.at(-1) === "") lines.pop();
        for (const line of lines) onLine(stream, line);
      }
    }
    return answer;
  }

  private async answer(command: string, options: RemoteRunOptions): Promise<CommandResult> {
    let sudo = false;
    let script: string;
    let input = options.input;
    let docker: FakeCall["docker"];
    const dockerRoot = DOCKER_ROOT_RE.exec(command);
    if (dockerRoot?.[1]) {
      // The container's sh reads the script, with its input piped into it, on its stdin.
      const stdin = options.input ?? "";
      const piped = PIPED_RE.exec(stdin);
      if (!piped?.[1] || piped[2] === undefined) {
        throw new Error(`fake host: docker root without its piped script: ${stdin.slice(0, 80)}`);
      }
      docker = { image: dockerRoot[1], stdin };
      script = piped[2];
      const secrets = unquote(piped[1]);
      input = secrets === "" ? undefined : secrets;
    } else {
      let rest = command;
      if (rest.startsWith("sudo -n ")) {
        sudo = true;
        rest = rest.slice("sudo -n ".length);
      }
      if (!rest.startsWith("sh -c ")) throw new Error(`unexpected command: ${command}`);
      script = unquote(rest.slice("sh -c ".length));
    }
    let asUser: string | undefined;
    // A root shell starts in the login's home (/root, mode 700), which deploy cannot enter.
    if (script.startsWith("runuser ")) {
      throw new Error(
        `fake host: runuser from the login's home, which deploy cannot enter: ${command}`,
      );
    }
    const wrapped = /^cd \/ && runuser -u (\S+) -- sh -c ('[\s\S]*')$/.exec(script);
    if (wrapped?.[1] && wrapped[2]) {
      asUser = wrapped[1];
      script = unquote(wrapped[2]);
    }
    const name = /^# opscrew-host: (\S+)/.exec(script)?.[1] ?? "";
    const params = scriptParams(script);
    const call: FakeCall = {
      command,
      name,
      script,
      params,
      sudo,
      ...(asUser ? { asUser } : {}),
      ...(docker ? { docker } : {}),
    };
    if (input !== undefined) call.input = input;
    this.calls.push(call);

    if (this.dropOn.has(name)) {
      this.dropOn.delete(name);
      throw new Error("ssh: connection reset by peer");
    }
    if (sudo && this.sudo !== "nopasswd") {
      return result("", 1, "sudo: a password is required\n");
    }
    if (docker !== undefined && !this.dockerAccess) {
      return result("", 1, "permission denied while trying to connect to the Docker daemon socket\n");
    }
    const root = sudo || docker !== undefined || this.login === "root";
    if (asUser !== undefined && !root) throw new Error(`fake host: runuser without root: ${command}`);
    const failure = this.failScripts.get(name);
    if (failure !== undefined) return fail(failure);
    if (this.echoStdinOn === name) return result("", 1, `got: ${input ?? ""}`);
    // The runner's own scripts run as deploy: through runuser from root, or as the deploy login.
    const deploy = asUser === "deploy" || (asUser === undefined && !root && this.login === "deploy");
    if (/^github-runner(\.remove)?\.(check|apply|verify)$/.test(name)) {
      if (!deploy) throw new Error(`fake host: ${name} must run as deploy`);
      return this.runnerScript(name, params, input ?? "");
    }
    if (name === "platform-runner.tools.apply") return result();
    if (/^platform-runner(\.remove)?\.(check|apply|verify)$|^platform-runner\.(download|discard)\.apply$/.test(name)) {
      if (!deploy) throw new Error(`fake host: ${name} must run as deploy`);
      return this.platformRunnerScript(name, params, input ?? "");
    }
    if (name === "runner-sops.packages") {
      if (!root || deploy) throw new Error("fake host: packages need root");
      this.gpg = true;
      return result();
    }
    if (/^runner-sops(\.remove)?\.(check|apply|verify)$/.test(name)) {
      if (!deploy) throw new Error(`fake host: ${name} must run as deploy`);
      return "KIND" in params && params.KIND !== "age"
        ? this.runnerKeyScript(name, params, input ?? "")
        : this.runnerSopsScript(name, params);
    }
    if (/^grant\.(check|apply|verify)$/.test(name)) {
      if (!deploy) throw new Error(`fake host: ${name} must run as deploy`);
      return this.grantScript(name, params, input ?? "");
    }
    if (/^previews(\.remove)?\.(check|apply|verify)$/.test(name)) {
      if (!deploy) throw new Error(`fake host: ${name} must run as deploy`);
      return this.previewsScript(name, params, input ?? "");
    }
    // The drills step's own scripts run as deploy; its removal's as root, or as the login (the
    // deploy user) on a server OpsCrew created.
    if (/^drills\.(check|apply|verify)$/.test(name)) {
      if (!deploy) throw new Error(`fake host: ${name} must run as deploy`);
      return this.drillsScript(name, params, input ?? "");
    }
    if (/^uptime-report\.remove\.(check|apply|verify)$/.test(name)) {
      if (!root || asUser !== undefined) throw new Error(`fake host: ${name} must run as root`);
      return this.uptimeReportRemoveScript(name, params);
    }
    if (/^drills\.remove\.(check|apply|verify)$/.test(name)) {
      const asLogin = params.RUN_AS === "login" && deploy && !root;
      if (!asLogin && (!root || asUser !== undefined)) {
        throw new Error(`fake host: ${name} must run as root`);
      }
      return this.drillsRemoveScript(name, params);
    }
    if (/^(check-key|unlock-key)(\.remove)?\.(check|apply|verify)$/.test(name)) {
      if (!deploy) throw new Error(`fake host: ${name} must run as deploy`);
      return this.checkKeyScript(name, params);
    }
    // A second app's deploy key, as the login (the deploy user) on a server OpsCrew created.
    if (/^deploy-key\.app\.(check|apply|verify)$/.test(name)) {
      if (!deploy || root) throw new Error(`fake host: ${name} must run as the deploy login`);
      return this.appKeyScript(name, params);
    }
    // A second app's folders, as that login: the shared folders are deploy's there.
    if (/^app-dirs\./.test(name) && deploy && !root) {
      if (name.startsWith("app-dirs.teardown.") && params.IMAGE === undefined) {
        throw new Error(`fake host: ${name} as the login needs its image`);
      }
      return this.handle(name, params, true, input ?? "");
    }
    return this.handle(name, params, root && asUser === undefined, input ?? "");
  }

  /**
   * A second app's deploy-key step (`deploy-key.app`): its lines hold a key of `DROP` (no comment
   * line does); every other line stays, in its order, while the key lines among them (trimmed,
   * not a check's or a preview's in OpsCrew's form) have the SHA-256 `OTHERS_SHA256`.
   */
  private appKeyScript(name: string, p: Record<string, string>): CommandResult {
    const deploy = this.users.get("deploy");
    if (deploy === undefined) return fail("The deploy user has no home directory.");
    const drop = FakeHost.words(p.DROP);
    const own = (line: string) =>
      !line.trim().startsWith("#") && drop.includes(line.trim().split(/\s+/)[1] ?? "");
    const others = deploy.keys.filter((line) => !own(line));
    const sum = sha256(
      others
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("#") && !CHECK_LINE.test(line))
        .map((line) => `${line}\n`)
        .join(""),
    );
    const keys = [p.KEY_1 ?? "", p.KEY_2 ?? ""].filter(Boolean);
    const mine = deploy.keys.filter(own);
    const ok =
      sum === p.OTHERS_SHA256 &&
      mine.length === Number(p.COUNT) &&
      keys.every((key) => mine.includes(key));
    if (name.endsWith(".check")) return this.check(ok);
    if (name.endsWith(".verify")) return this.verify(ok, p);
    if (sum !== p.OTHERS_SHA256) {
      return fail(
        "The deploy user's authorized_keys changed since this plan was made, so OpsCrew changed nothing. Make a fresh plan.",
      );
    }
    deploy.keys = [...others, ...keys];
    return result();
  }

  // -------------------------------------------------------------------------------------------
  // model helpers

  private installed(name: string): boolean {
    return this.packages.has(name);
  }

  private dockerMajor(): number {
    const version = this.packages.get("docker-ce");
    return version ? Number.parseInt(version.replace(/^\d+:/, ""), 10) : 0;
  }

  /** The engine is `min` (the docker step's MIN_VERSION) or newer; true without one. */
  private dockerAtLeast(min: string | undefined): boolean {
    if (min === undefined) return true;
    const parts = (text: string) => text.replace(/^\d+:/, "").split(/[.-]/).slice(0, 3).map(Number);
    const have = parts(this.packages.get("docker-ce") ?? "0.0.0");
    const at = parts(min).map((want, i) => (have[i] ?? 0) - want).find((d) => d !== 0);
    return at === undefined || at > 0;
  }

  private group(name: string): boolean {
    if (name === "docker") return this.installed("docker-ce") || this.installed("docker.io");
    return [...this.users.values()].some((user) => user.groups.includes(name));
  }

  /** Effective sshd settings: an earlier drop-in, then OpsCrew's, then the main file. */
  effectiveSshd() {
    const values: Record<string, string> = {};
    const apply = (settings: Record<string, string>) => {
      for (const [key, value] of Object.entries(settings)) values[key] ??= value;
    };
    if (this.sshdIncludesDropIns && this.sshdEarlierDropIn) apply(this.sshdEarlierDropIn);
    const dropIn = this.files.get(SSHD_DROP_IN);
    if (this.sshdIncludesDropIns && dropIn !== undefined) {
      const settings: Record<string, string> = {};
      for (const line of dropIn.split("\n")) {
        const match = /^(\w+)\s+(\S+)$/.exec(line.trim());
        if (match?.[1] && match[2] && !line.startsWith("#")) settings[match[1].toLowerCase()] = match[2];
      }
      apply(settings);
    }
    apply({
      permitrootlogin: this.sshdBase.permitRootLogin,
      passwordauthentication: this.sshdBase.passwordAuthentication ? "yes" : "no",
      kbdinteractiveauthentication: this.sshdBase.kbdInteractiveAuthentication ? "yes" : "no",
    });
    return values;
  }

  private sshdT(): string {
    const eff = this.effectiveSshd();
    const root = eff.permitrootlogin === "prohibit-password" ? "without-password" : eff.permitrootlogin;
    return [
      ...this.sshdBase.port.map((port) => `port ${port}`),
      "addressfamily any",
      ...this.sshdBase.port.map((port) => `listenaddress [::]:${port}`),
      `permitrootlogin ${root}`,
      "pubkeyauthentication yes",
      `passwordauthentication ${eff.passwordauthentication}`,
      `kbdinteractiveauthentication ${eff.kbdinteractiveauthentication}`,
      "usepam yes",
      `authenticationmethods ${this.sshdBase.authenticationMethods}`,
      "authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2",
      `authorizedkeyscommand ${this.sshdBase.authorizedKeysCommand}`,
      `allowtcpforwarding ${this.sshdBase.allowTcpForwarding}`,
      ...this.sshdBase.allowUsers.map((user) => `allowusers ${user}`),
      ...this.sshdBase.allowGroups.map((group) => `allowgroups ${group}`),
    ].join("\n");
  }

  private ufwAdded(): string {
    if (this.ufwRules.length === 0) return "Added user rules (see 'ufw status' for running firewall):\n(None)";
    return [
      "Added user rules (see 'ufw status' for running firewall):",
      ...this.ufwRules.map((rule) => `ufw ${rule.rule}${rule.comment ? ` comment '${rule.comment}'` : ""}`),
    ].join("\n");
  }

  private ufwDefaultsText(): string {
    const word = { allow: "ACCEPT", deny: "DROP", reject: "REJECT" } as Record<string, string>;
    return [
      `DEFAULT_INPUT_POLICY="${word[this.ufwDefaults.incoming]}"`,
      `DEFAULT_OUTPUT_POLICY="${word[this.ufwDefaults.outgoing]}"`,
      `DEFAULT_FORWARD_POLICY="${word[this.ufwDefaults.routed]}"`,
      `IPV6=${this.ufwIpv6}`,
    ].join("\n");
  }

  private hasRule(rule: string): boolean {
    return this.ufwRules.some((existing) => existing.rule === `allow ${rule}`);
  }

  private dropInOk(p: Record<string, string>): boolean {
    const dropIn = this.files.get(SSHD_DROP_IN);
    return dropIn !== undefined && sha256(dropIn) === p.DROPIN_SHA256;
  }

  private autoUpgradesOn(): boolean {
    return this.installed("unattended-upgrades") && (this.distroAutoUpgrades || this.files.has(AUTO_UPGRADES_FILE));
  }

  private fail2banOk(p: Record<string, string>): boolean {
    const jail = this.files.get(FAIL2BAN_JAIL_PATH);
    return this.fail2banActive && jail !== undefined && sha256(jail) === p.JAIL_SHA256;
  }

  private running(project: string): boolean {
    return this.containers.some((container) => container.project === project);
  }

  private deployUserOk(): boolean {
    return this.users.get("deploy")?.groups.includes("docker") ?? false;
  }

  /** authorized_keys without the check key's line (each line ending in a newline) has the SHA-256. */
  private deployKeysOk(sum: string): boolean {
    const deploy = this.users.get("deploy");
    const keys = deploy?.keys.filter((key) => !CHECK_LINE.test(key)) ?? [];
    return deploy !== undefined && sha256(keys.map((key) => `${key}\n`).join("")) === sum;
  }

  /** The record file `RECORD_FILE` exists and names another project than `PROJECT_ID`. */
  private otherProject(p: Record<string, string>): boolean {
    const current = this.files.get(p.RECORD_FILE ?? "");
    return current !== undefined && !current.includes(`"projectId":"${p.PROJECT_ID}"`);
  }

  private dirOk(path: string): boolean {
    const dir = this.dirs.get(path);
    return dir !== undefined && dir.owner === "deploy" && dir.group === "deploy" && dir.mode === "750";
  }

  /** What `ls -A <path> | wc -l` prints: the files the fake keeps there and its folders. */
  private entries(path: string): number {
    const children = [...this.dirs.keys()].filter((dir) => dir.startsWith(`${path}/`)).length;
    return (this.dirs.get(path)?.entries ?? 0) + children;
  }

  /** The words of a space-separated script parameter. */
  private static words(value: string | undefined): string[] {
    return (value ?? "").split(" ").filter(Boolean);
  }

  /** Removes a folder and everything in it (the files OpsCrew's fake keeps there too). */
  private removeDir(path: string): void {
    this.dirs.delete(path);
    for (const dir of [...this.dirs.keys()]) if (dir.startsWith(`${path}/`)) this.dirs.delete(dir);
    this.removeUnder(path);
  }

  /** True when `path` is under `dir`, but not one of `keep` or under it. */
  private static goesBut(path: string, dir: string, keep: readonly string[]): boolean {
    return (
      path.startsWith(`${dir}/`) &&
      !keep.some((kept) => path === kept || path.startsWith(`${kept}/`))
    );
  }

  /** Empties `dir` but `keep` (folders or files in it) and what is in those folders. */
  private removeBut(dir: string, keep: readonly string[]): void {
    for (const path of [...this.files.keys()]) if (FakeHost.goesBut(path, dir, keep)) this.files.delete(path);
    for (const path of [...this.dirs.keys()]) if (FakeHost.goesBut(path, dir, keep)) this.dirs.delete(path);
    // Its own entries are then the kept files (the kept folders count as folders).
    const kept = this.dirs.get(dir);
    const files = keep.filter((path) => this.files.has(path)).length;
    if (kept !== undefined) this.dirs.set(dir, { ...kept, entries: files });
  }

  private removeProject(project: string, volumes: boolean): void {
    this.containers = this.containers.filter((container) => container.project !== project);
    if (volumes) this.volumes.delete(project);
    // docker-proxy listeners go with the last container that published their port.
    this.listeners = this.listeners.filter(
      (listener) =>
        listener.process !== "docker-proxy" ||
        this.containers.some((container) => container.ports.includes(`:${listener.port}->`)),
    );
  }

  private removeUnder(dir: string): void {
    for (const path of [...this.files.keys()]) if (path.startsWith(`${dir}/`)) this.files.delete(path);
  }

  /** `<name> <record on one line>` for each file in /etc/opscrew/apps, as the snippet prints it. */
  private appRecordLines(): string {
    return [...this.files.entries()]
      .filter(([path]) => path.startsWith(`${APP_RECORDS_DIR}/`) && path.endsWith(".json"))
      .map(([path, text]) => `${path.slice(APP_RECORDS_DIR.length + 1, -".json".length)} ${text.replace(/\n/g, " ")}`)
      .sort()
      .join("\n");
  }

  // -------------------------------------------------------------------------------------------
  // inspection output

  /** The runners section, as the snippet prints it. */
  private runnerLines(): string {
    return [...this.runners.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([app, runner]) =>
          runner.platform !== undefined
            ? `${app} no ${runner.active ? "active" : "inactive"} - - - ${runnerUnitSha256(app, runner)}`
            :
          `${app} ${runner.registered ? "yes" : "no"} ${runner.active ? "active" : "inactive"} ${runner.version} ${runner.label} ${runner.url} ${runnerUnitSha256(app, runner)}`,
      )
      .join("\n");
  }

  /** The other platforms' runners, as their snippet prints them. */
  private platformRunnerLines(): string {
    return [...this.runners.entries()]
      .filter(([, runner]) => runner.platform !== undefined)
      .map(([app, runner]) =>
        [
          app,
          runner.platform,
          runner.active ? "active" : "inactive",
          runner.registered ? runner.version : "-",
          runner.registered ? runner.label : "-",
          runner.url,
          runner.id ?? "-",
          runnerUnitSha256(app, runner),
        ].join(" "),
      )
      .join("\n");
  }

  /** The `runner-sops` inspection section, as `RUNNER_SOPS_SNIPPET` prints it. */
  private runnerSopsLines(): string {
    return [...new Set([...this.runnerSops.keys(), ...this.runnerKeys.keys()])]
      .sort((a, b) => a.localeCompare(b))
      .map((app) => {
        const entry = this.runnerSops.get(app);
        return `${app} ${entry?.identity ? "yes" : "no"} ${entry?.keyMode || "-"} ${entry?.recipient || "-"} ${entry?.sopsSha256 || "-"}`;
      })
      .join("\n");
  }

  /** The `runner-keys` inspection section, as `RUNNER_KEYS_SNIPPET` prints it. */
  private runnerKeyLines(): string {
    return [...this.runnerKeys.entries()]
      .flatMap(([app, { gpg, given }]) => [
        ...(gpg === undefined ? [] : [`gpg ${app} yes ${gpg.fingerprint} ${gpg.email}`]),
        ...[...given.keys()].map((key) => `given ${app} ${key} yes`),
      ])
      .join("\n");
  }

  /**
   * What `inspectRunners` reads: the server's architecture, the runners, the apps' drills and the
   * runners' root parts.
   */
  private runnersInspection(): string {
    return [
      ["dpkg-arch", this.arch, 0],
      ["gpg", "", this.gpg ? 0 : 1],
      ["runners", this.runnerLines(), 0],
      ["platform-runners", this.platformRunnerLines(), 0],
      ["runner-sops", this.runnerSopsLines(), 0],
      ["runner-keys", this.runnerKeyLines(), 0],
      ["drills", this.drillLines(), 0],
      ["runners-prepared", "", this.runnerPrepared ? 0 : 1],
    ]
      .map(([name, text, exit]) => `\n${SECTION_MARK}${name}\n${text}\n${EXIT_MARK}${exit}`)
      .join("\n");
  }

  private inspection(root: boolean): string {
    const sections: [string, string, number][] = [];
    const add = (name: string, text: string, exit = 0) => sections.push([name, text, exit]);
    const users = [...this.users.entries()];
    add("whoami", this.login);
    add(
      "os-release",
      [
        `PRETTY_NAME="${this.os.pretty}"`,
        `NAME="${this.os.id === "ubuntu" ? "Ubuntu" : this.os.id}"`,
        `VERSION_ID="${this.os.versionId}"`,
        `VERSION_CODENAME=${this.os.codename}`,
        `ID=${this.os.id}`,
        ...(this.os.idLike ? [`ID_LIKE="${this.os.idLike}"`] : []),
        ...(this.os.id === "ubuntu" ? [`UBUNTU_CODENAME=${this.os.codename}`] : []),
      ].join("\n"),
    );
    add("dpkg-arch", this.arch);
    add("uname", MACHINE[this.arch as keyof typeof MACHINE] ?? this.arch);
    add("nproc", "2");
    const x86 = this.arch === "amd64";
    add("cpu-flags", x86 ? `flags\t\t: ${this.cpuFlags}` : "", x86 ? 0 : 1);
    add("kernel", this.kernel.join("\n"));
    add(
      "free",
      [
        "               total        used        free      shared  buff/cache   available",
        `Mem:      ${this.memoryBytes}   1000000000   500000000     1000000  1000000000  ${this.memoryBytes - 1_000_000_000}`,
        "Swap:              0           0           0",
      ].join("\n"),
    );
    add(
      "df",
      `Filesystem     1-blocks       Used   Available Capacity Mounted on\n/dev/sda1   80000000000 20000000000 ${this.diskFreeBytes} 25% /`,
    );
    add("systemd", "", this.systemd ? 0 : 1);
    add("gpg", "", this.gpg ? 0 : 1);
    add("flock", this.flock ? "/usr/bin/flock" : "", this.flock ? 0 : 1);
    add("addresses", this.addresses.join("\n"));
    add("sshd", root ? this.sshdT() : "", root ? 0 : 1);
    add("openssh", `OpenSSH_${this.os.openssh}p1, OpenSSL 3.0.13 30 Jan 2024`);
    add("sshd-include", this.sshdIncludesDropIns ? "Include /etc/ssh/sshd_config.d/*.conf" : "", this.sshdIncludesDropIns ? 0 : 1);
    const dropIn = this.files.get(SSHD_DROP_IN);
    add("sshd-dropin", dropIn ?? "", dropIn === undefined ? 1 : 0);
    add("logins-nss", `passwd:         files systemd${this.nssSources.map((s) => ` ${s}`).join("")}`);
    add("logins-pam", this.pamModules.join("\n"), this.pamModules.length > 0 ? 0 : 1);
    add("dpkg-interrupted", this.dpkgInterrupted ? "0001" : "", this.dpkgInterrupted ? 0 : 0);
    add(
      "listeners",
      [
        ...this.listeners.map(
          (l) =>
            `${l.proto}   ${l.proto === "tcp" ? "LISTEN" : "UNCONN"} 0      4096   ${l.address}:${l.port}   0.0.0.0:*    users:(("${l.process}",pid=100,fd=3))`,
        ),
        // A WireGuard interface's socket is the kernel's: ss names no process.
        ...[...this.wireguard]
          .filter(([, wg]) => wg.active)
          .map(([iface]) => `udp   UNCONN 0      0      0.0.0.0:${networkPort(iface)}   0.0.0.0:*`),
      ].join("\n"),
    );
    const up = [...this.wireguard].filter(([, wg]) => wg.active);
    add(
      "wireguard",
      up
        .map(
          ([iface], i) =>
            `${7 + i}: ${iface}: <POINTOPOINT,NOARP,UP,LOWER_UP> mtu 1420 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000\\    link/none `,
        )
        .join("\n"),
    );
    add(
      "routes",
      [
        ...this.routes,
        ...up.map(([iface, wg]) => {
          const [ip = ""] = wg.address.split("/");
          return `${ip.replace(/\.\d+$/, ".0")}/24 dev ${iface} proto kernel scope link src ${ip}`;
        }),
      ].join("\n"),
    );
    const unit = (name: string, active: boolean) => `${name} ${active ? "active" : "inactive"}`;
    add(
      "units",
      [
        unit("firewalld", this.firewalld),
        unit("nftables", this.nftablesService),
        unit("docker", this.dockerRunning),
        unit("fail2ban", this.fail2banActive),
      ].join("\n"),
    );
    const daemon = this.files.get(DOCKER_DAEMON_JSON_PATH);
    add("docker-daemon", daemon ?? "", daemon === undefined ? 1 : 0);
    const jail = this.files.get(FAIL2BAN_JAIL_PATH);
    add("fail2ban-jail", jail ?? "", jail === undefined ? 1 : 0);
    const sshdJail = this.fail2banActive && (jail !== undefined || this.fail2banOwnJail);
    add("fail2ban-sshd", sshdJail ? "Status for the jail: sshd" : "", sshdJail ? 0 : 255);
    add("upgrades-enabled", this.upgradesServiceEnabled ? "enabled" : "disabled");
    add("ready", "", this.files.has(READY_FLAG) ? 0 : 1);
    if (this.installed("ufw")) {
      add("ufw-status", `Status: ${this.ufwActive ? "active" : "inactive"}`);
      add("ufw-added", this.ufwAdded());
      add("ufw-defaults", this.ufwDefaultsText());
    } else {
      add("ufw-status", "", 127);
      add("ufw-added", "", 127);
      add("ufw-defaults", "", 2);
    }
    const save4 = this.iptablesSave(this.iptables, this.web4);
    const save6 = this.ip6tables;
    add("iptables", save4, save4 ? 0 : 127);
    add("ip6tables", save6, save6 ? 0 : 127);
    add("nft", this.nft, this.nft ? 0 : 127);
    add("snap-docker", this.snapDocker ? "Name Version Rev Tracking Publisher Notes\ndocker 27.2.0 2963 latest/stable canonical** -" : "", this.snapDocker ? 0 : 1);
    add(
      "packages",
      [...this.packages.entries()].map(([name, version]) => `${name}|install ok installed|${version}`).join("\n"),
      1,
    );
    const anyDocker = this.installed("docker-ce") || this.installed("docker.io") || this.snapDocker || this.strayDocker || this.installed("podman-docker");
    add(
      "docker-cli",
      this.installed("podman-docker") ? "podman version 4.9.3" : anyDocker ? "Docker version 28.5.1, build e180ab8" : "",
      anyDocker ? 0 : 127,
    );
    const engine = this.packages.get("docker-ce")?.replace(/^\d+:/, "").replace(/-.*/, "");
    add("docker-server", this.dockerRunning && engine ? engine : "", this.dockerRunning ? 0 : 1);
    add("docker-compose", this.installed("docker-compose-plugin") ? "2.39.4" : "", this.installed("docker-compose-plugin") ? 0 : 1);
    add("docker-buildx", this.installed("docker-buildx-plugin") ? "github.com/docker/buildx v0.29.1" : "", this.installed("docker-buildx-plugin") ? 0 : 1);
    const sources = [...this.files.keys()].filter((path) => path.startsWith("/etc/apt/sources.list.d/docker"));
    add("docker-sources", sources.join("\n"), sources.length > 0 ? 2 : 2);
    add(
      "containers",
      this.dockerRunning
        ? this.containers
            .map(
              (c) =>
                `${c.name}|${c.project}|${c.stopped ? "" : c.ports}|${c.stopped ? "exited" : "running"}|${(c.networks ?? []).join(",")}`,
            )
            .join("\n")
        : "",
      this.dockerRunning ? 0 : 1,
    );
    add(
      "volumes",
      this.dockerRunning
        ? [...this.volumes.entries()].flatMap(([project, count]) => Array(count).fill(project)).join("\n")
        : "",
      this.dockerRunning ? 0 : 1,
    );
    add("docker-exec", `ExecStart={ path=/usr/bin/dockerd ; argv[]=/usr/bin/dockerd -H fd:// ${this.dockerdFlags.join(" ")} }`);
    add("docker-swarm", this.dockerRunning ? (this.swarm ? "active" : "inactive") : "", this.dockerRunning ? 0 : 1);
    add(
      "docker-swarm-stacks",
      this.dockerRunning && this.swarm
        ? this.swarmStacksFailed
          ? "---OPSCREW_SWARM_STACKS_FAILED---"
          : this.swarmStacks.join("\n")
        : "",
      0,
    );
    add(
      "users",
      users
        .filter(([, user]) => user.uid === 0 || user.uid >= 1000)
        .map(([name, user]) => `${name}:${user.uid}:${root && user.password ? "pw" : "nopw"}:${user.keys.length > 0 ? "keys" : "nokeys"}`)
        .join("\n"),
    );
    const deploy = this.users.get("deploy");
    add("deploy", deploy ? deploy.groups.join(" ") : "", deploy ? 0 : 2);
    add("deploy-keys", deploy ? deploy.keys.join("\n") : "", deploy && deploy.keys.length > 0 ? 0 : 1);
    const dirLine = (path: string) => {
      const dir = this.dirs.get(path);
      return dir ? `${path} dir ${dir.owner} ${dir.group} ${dir.mode} ${this.entries(path)}` : `${path} absent`;
    };
    const children = [...this.dirs.keys()].filter((path) => /^\/srv\/(apps|data)\/[^/]+$/.test(path)).sort();
    add("dirs", [...SHARED_DIRS, RUNNERS_DIR, ...children].map(dirLine).join("\n"));
    const apps = children
      .filter((path) => path.startsWith("/srv/apps/"))
      .map((path) => path.slice("/srv/apps/".length));
    add(
      "runtime-files",
      apps
        .flatMap((app) =>
          [
            ...RUNTIME_FILE_NAMES,
            ...[...(this.appFiles.get(app)?.keys() ?? [])].filter(
              (name) =>
                name.endsWith(".env") && !(RUNTIME_FILE_NAMES as readonly string[]).includes(name),
            ),
          ].map((name) => {
            // The app's site on the edge is a file of the edge's folder (deploy:deploy, 644), the
            // site file of the proxy the edge's Compose file is stamped with.
            const stamp = /^x-opscrew-edge-proxy: *(\S+) *$/m.exec(
              this.files.get(`${EDGE_DIR}/compose.yaml`) ?? "",
            )?.[1];
            const ext = stamp === "nginx" ? "conf" : stamp === "openlitespeed" ? "vhconf" : "";
            const site = this.files.get(
              ext === "" ? runtimeFilePath(app, "site") : `${EDGE_DIR}/sites/${app}.${ext}`,
            );
            const file =
              name === "site"
                ? site === undefined
                  ? undefined
                  : { content: site, owner: "deploy", group: "deploy", mode: "644" }
                : this.appFiles.get(app)?.get(name);
            if (file === undefined) return `${app} ${name} absent`;
            if (file.kind !== undefined) return `${app} ${name} ${file.kind}`;
            const hashed = (HASHED_RUNTIME_FILES as readonly string[]).includes(name);
            return `${app} ${name} file ${file.owner} ${file.group} ${file.mode} ${hashed ? sha256(file.content) : "-"}`;
          }),
        )
        .join("\n"),
    );
    const periodic = this.autoUpgradesOn() ? "1" : "0";
    add(
      "apt-periodic",
      `APT::Periodic::Update-Package-Lists "${periodic}";\nAPT::Periodic::Unattended-Upgrade "${periodic}";`,
    );
    add(
      "sysctl",
      [
        ...[...this.sysctl].map(([key, value]) => `live ${key} ${value}`),
        ...[...this.sysctlFile()].map(([key, value]) => `file ${key} ${value}`),
      ].join("\n"),
    );
    add(
      "ipv6",
      [
        ...(this.ipv6.route ? ["route"] : []),
        ...(this.ipv6.forwarding ? ["forwarding"] : []),
        ...(this.files.has(IPV6_APPROVED_FILE) ? ["approved"] : []),
      ].join("\n"),
    );
    add("tuning", this.tuningLines(root));
    // The records are root's only (/etc/opscrew is 0700): a login without root reads none.
    add("apps", root ? this.appRecordLines() : "");
    const record = this.files.get(RECORD_PATH);
    add("record", record ?? "", record === undefined ? 1 : 0);
    add(
      "pending-undo",
      ["sshd", "ufw", "ssh-firewall"].map((step) => `${step} ${this.timers.has(step) ? "active" : "inactive"}`).join("\n"),
    );
    const addon = (name: string, dir: string, secret: string) => {
      const compose = this.files.get(`${dir}/compose.yaml`);
      if (compose === undefined) return `${name} absent`;
      const id = this.files.get(`${dir}/tunnel.id`)?.trim() || "-";
      return `${name} installed ${sha256(compose)} ${this.files.get(`${dir}/${secret}`) ? "yes" : "no"} ${id}`;
    };
    // Each app's tunnel connector in its folder of /srv/opscrew/cloudflared.
    const tunnelApps = [
      ...new Set(
        [...this.files.keys()]
          .map((path) => new RegExp(`^${TUNNELS_DIR}/([a-z0-9-]+)/`).exec(path)?.[1])
          .filter((app): app is string => app !== undefined),
      ),
    ].sort();
    add(
      "addons",
      [
        ...tunnelApps.map((app) => addon(`tunnel:${app}`, `${TUNNELS_DIR}/${app}`, "tunnel.env")),
        addon("portainer", PORTAINER_DIR, "admin_password"),
        ...ADDON_KINDS.map((kind) => {
          const dir = addonDir(kind, "root");
          if (!this.madeDirs.has(dir)) return `${kind} absent`;
          const compose = this.files.get(`${dir}/compose.yaml`);
          const data = this.madeDirs.has(`${dir}/data`) ? "yes" : "no";
          return compose === undefined
            ? `${kind} kept - ${data} -`
            : `${kind} installed ${sha256(compose)} ${data} -`;
        }),
      ].join("\n"),
    );
    add("monitoring", this.monitoringLines());
    add("runners", this.runnerLines());
    add("platform-runners", this.platformRunnerLines());
    add("runner-sops", this.runnerSopsLines());
    add("runner-keys", this.runnerKeyLines());
    add("previews", this.previewLines());
    add("snapshot-schedules", this.snapshotScheduleLines());
    add("snapshot-dirs", this.snapshotDirLines());
    add("game-data", this.gameDataLines());
    add("drills", this.drillLines());
    const fileLine = (name: string, path: string) => {
      const content = this.files.get(path);
      return `file ${name} ${content === undefined ? "-" : sha256(content)}`;
    };
    add(
      "web-filter",
      [
        fileLine("script", WEB_FILTER_SCRIPT),
        fileLine("unit", WEB_FILTER_UNIT),
        fileLine("dropin", WEB_FILTER_DROP_IN),
        fileLine("nftdropin", WEB_FILTER_NFT_DROP_IN),
        `enabled ${this.webFilterUnit.enabled ? "enabled" : "disabled"}`,
        `active ${this.webFilterUnit.active ? "active" : "inactive"}`,
        `table6 ${this.web6 ?? "-"}`,
      ].join("\n"),
    );
    add(
      "docker-firewall",
      this.dockerRunning ? `{"Driver":"${this.dockerFirewall}"}` : "",
      this.dockerRunning ? 0 : 1,
    );
    add(
      "ssh-connection",
      this.sshClient ? `${this.sshClient.address} 50022 192.168.1.20 ${this.sshClient.port}` : "",
    );
    add(
      "ssh-firewall",
      [
        `nft ${this.nftInstalled ? "yes" : "no"}`,
        fileLine("rules", SSH_FIREWALL_RULES),
        fileLine("unit", SSH_FIREWALL_UNIT),
        `enabled ${this.sshFirewall.enabled ? "enabled" : "disabled"}`,
        `table ${this.sshFirewall.table ?? ""}`,
      ].join("\n"),
    );
    add("dns-updaters", this.dnsUpdaterLines());
    add("dns-updater-files", this.dnsUpdaterFileLines());
    add("uptime-report", this.uptimeReportLines(root));
    add("game-agent-bounds", this.gameAgentBoundsLines());
    add("copy-control", this.copyControlLines());
    return sectionsOutput(sections);
  }

  /** Copy-control forced command script as `COPY_CONTROL_SNIPPET` prints it. */
  private copyControlLines(): string {
    const content = this.files.get(COPY_CONTROL_SCRIPT);
    if (content === undefined) return "";
    const modeSpec = this.fileModes.get(COPY_CONTROL_SCRIPT) ?? "0:0:755";
    const parts = modeSpec.split(":");
    const uid = parts[0] === "0" ? "root" : (parts[0] ?? "root");
    const gid = parts[1] === "0" ? "root" : (parts[1] ?? "root");
    const mode = parts[2] ?? "755";
    const lines = [`script ${mode} ${uid}:${gid} ${sha256(content)}`];
    const line2 = content.split("\n")[1] ?? "";
    const match = /^# opscrew-copy-control version (\d+)$/.exec(line2);
    if (match?.[1] !== undefined) lines.push(`version ${match[1]}`);
    return lines.join("\n");
  }

  /** Root-owned game-server bounds manifests as `GAME_AGENT_BOUNDS_SNIPPET` prints them. */
  private gameAgentBoundsLines(): string {
    const prefix = `${GAME_AGENT_HOST_DIR}/`;
    const suffix = "/bounds.json";
    return [...this.files.entries()]
      .filter(([path]) => path.startsWith(prefix) && path.endsWith(suffix))
      .map(([path, content]) => {
        const app = path.slice(prefix.length, -suffix.length);
        const mode = this.fileModes.get(path) ?? "0:0:644";
        return !app.includes("/") && mode === "0:0:644" ? `${app} ${sha256(content)}` : "";
      })
      .filter(Boolean)
      .sort()
      .join("\n");
  }

  /** The uptime report's instances, by their config files. */
  private uptimeReportInstances(): string[] {
    const dir = `${UPTIME_REPORT_CONFIG_DIR}/`;
    return [...this.files.keys()]
      .filter((path) => path.startsWith(dir) && path.endsWith(".conf"))
      .map((path) => path.slice(dir.length, -".conf".length))
      .sort();
  }

  /**
   * The uptime report as `UPTIME_REPORT_SNIPPET` prints it: its instances only for root, since
   * their folder is 0700 and root's, as OpsCrew writes it.
   */
  private uptimeReportLines(root: boolean): string {
    const hashed = (name: string, path: string, mode: string) => {
      const content = this.files.get(path);
      return content === undefined ? [] : [`${name} ${mode} root ${sha256(content)}`];
    };
    const version = /^# opscrew-uptime-report version (\d+)$/.exec(
      (this.files.get(UPTIME_REPORT_SCRIPT) ?? "").split("\n")[1] ?? "",
    )?.[1];
    return [
      ...hashed("script", UPTIME_REPORT_SCRIPT, "755"),
      ...hashed("service", UPTIME_REPORT_SERVICE_UNIT, "644"),
      ...hashed("timer", UPTIME_REPORT_TIMER_UNIT, "644"),
      ...(this.madeDirs.has(UPTIME_REPORT_CONFIG_DIR) ? ["dir 700 root"] : []),
      ...(version === undefined ? [] : [`version ${version}`]),
      ...["curl", "openssl"].filter((tool) => this.installed(tool)).map((tool) => `tool ${tool}`),
      ...(root ? this.uptimeReportInstances() : []).flatMap((instance) => {
        const config = this.files.get(`${UPTIME_REPORT_CONFIG_DIR}/${instance}.conf`) ?? "";
        const app = /^app=([a-z0-9-]*)$/m.exec(config)?.[1] ?? "";
        const on = this.uptimeReportTimers.has(instance) ? "enabled active" : "disabled inactive";
        return [
          `config ${instance} 600 root ${sha256(config)}`,
          `app ${instance} ${app}`,
          ...hashed(`key ${instance}`, `${UPTIME_REPORT_CONFIG_DIR}/${instance}.key`, "600"),
          `unit ${instance} ${on}`,
        ];
      }),
    ].join("\n");
  }

  /**
   * The uptime report's removal (`uptime-report.remove.*`): each instance's timer, config, key and
   * state, never another app's; with `SHARED`, the script, units and folder once no other is left.
   */
  private uptimeReportRemoveScript(name: string, p: Record<string, string>): CommandResult {
    const instances = (p.INSTANCES ?? "").split(" ").filter(Boolean);
    const files = (instance: string) => [
      `${UPTIME_REPORT_CONFIG_DIR}/${instance}.conf`,
      `${UPTIME_REPORT_CONFIG_DIR}/${instance}.key`,
      `${UPTIME_REPORT_STATE_DIR}/${instance}/state`,
    ];
    const shared = [UPTIME_REPORT_SCRIPT, UPTIME_REPORT_SERVICE_UNIT, UPTIME_REPORT_TIMER_UNIT];
    const othersLeft = () =>
      this.uptimeReportInstances().some((instance) => !instances.includes(instance));
    const gone = () =>
      instances.every(
        (instance) =>
          !this.uptimeReportTimers.has(instance) &&
          files(instance).every((path) => !this.files.has(path)),
      ) &&
      (p.SHARED !== "true" || othersLeft() || shared.every((path) => !this.files.has(path)));
    if (name.endsWith(".check")) return this.check(gone());
    if (name.endsWith(".verify")) return this.verify(gone(), p);
    for (const instance of instances) {
      const config = this.files.get(files(instance)[0] ?? "");
      if (p.APP && config !== undefined && !config.split("\n").includes(`app=${p.APP}`)) {
        return fail(`The uptime report ${instance} on this server is not "${p.APP}"'s, so OpsCrew does not remove it. Nothing was changed.`);
      }
    }
    for (const instance of instances) {
      this.uptimeReportTimers.delete(instance);
      for (const path of files(instance)) this.files.delete(path);
    }
    if (p.SHARED === "true" && !othersLeft()) {
      for (const path of shared) this.files.delete(path);
      this.madeDirs.delete(UPTIME_REPORT_CONFIG_DIR);
    }
    return result();
  }

  /** `stat -c '%a %U'` of a file OpsCrew wrote. */
  private modeOf(path: string, written: string): string {
    return this.updaterModes.get(path) ?? written;
  }

  /** The apps that have an updater config, sorted. */
  private dnsUpdaterApps(): string[] {
    const prefix = `${DNS_UPDATER_CONFIG_DIR}/`;
    return [...this.files.keys()]
      .filter((path) => path.startsWith(prefix) && path.endsWith(".json"))
      .map((path) => path.slice(prefix.length, -".json".length))
      .sort();
  }

  /** The updaters' section as `DNS_UPDATERS_SNIPPET` prints it (never a token). */
  private dnsUpdaterLines(): string {
    return this.dnsUpdaterApps()
      .flatMap((app) => {
        const config = `${DNS_UPDATER_CONFIG_DIR}/${app}.json`;
        const tokenPath = `${DNS_UPDATER_CONFIG_DIR}/${app}.token`;
        const token = this.files.get(tokenPath);
        const state = this.files.get(`${DNS_UPDATER_STATE_DIR}/${app}/state.json`);
        const on = this.dnsUpdaterTimers.has(app);
        return [
          `config ${app} ${(this.files.get(config) ?? "").replace(/[\r\n]/g, " ")}`,
          `file ${app} ${this.modeOf(config, "600 root")}`,
          token === undefined ? `token ${app} absent` : `token ${app} ${this.modeOf(tokenPath, "600 root")} ${sha256(token)}`,
          `timer ${app} ${on ? "enabled active" : "disabled inactive"}`,
          ...(state === undefined ? [] : [`state ${app} ${state.replace(/[\r\n]/g, " ")}`]),
        ];
      })
      .join("\n");
  }

  /** The updater's shared files as `DNS_UPDATER_FILES_SNIPPET` prints them. */
  private dnsUpdaterFileLines(): string {
    const hashed = (name: string, path: string, written: string) => {
      const content = this.files.get(path);
      return content === undefined ? [] : [`${name} ${this.modeOf(path, written)} ${sha256(content)}`];
    };
    const version = /^# opscrew-dns-updater version (\d+)$/.exec(
      (this.files.get(DNS_UPDATER_SCRIPT) ?? "").split("\n")[1] ?? "",
    )?.[1];
    return [
      ...hashed("script", DNS_UPDATER_SCRIPT, "755 root"),
      ...hashed("service", DNS_UPDATER_SERVICE_UNIT, "644 root"),
      ...hashed("timer", DNS_UPDATER_TIMER_UNIT, "644 root"),
      ...(this.madeDirs.has(DNS_UPDATER_CONFIG_DIR) ? [`dir ${this.modeOf(DNS_UPDATER_CONFIG_DIR, "700 root")}`] : []),
      ...(version === undefined ? [] : [`version ${version}`]),
    ].join("\n");
  }

  /** The `dns-updater` step's check: the shared files and the app's instance as planned. */
  private dnsUpdaterOk(p: Record<string, string>): boolean {
    const is = (path: string | undefined, sum: string | undefined) => {
      const content = this.files.get(path ?? "");
      return content !== undefined && sha256(content) === sum;
    };
    const mode = (path: string | undefined, want: string) => this.files.has(path ?? "") && this.modeOf(path ?? "", want) === want;
    const version = Number(/^# opscrew-dns-updater version (\d+)$/.exec((this.files.get(DNS_UPDATER_SCRIPT) ?? "").split("\n")[1] ?? "")?.[1] ?? 0);
    const shared =
      version > Number(p.VERSION)
        ? this.files.has(DNS_UPDATER_SERVICE_UNIT) && this.files.has(DNS_UPDATER_TIMER_UNIT)
        : version === Number(p.VERSION) &&
          is(DNS_UPDATER_SCRIPT, p.SCRIPT_SHA256) &&
          is(DNS_UPDATER_SERVICE_UNIT, p.SERVICE_SHA256) &&
          is(DNS_UPDATER_TIMER_UNIT, p.TIMER_SHA256) &&
          mode(DNS_UPDATER_SCRIPT, "755 root") &&
          mode(DNS_UPDATER_SERVICE_UNIT, "644 root") &&
          mode(DNS_UPDATER_TIMER_UNIT, "644 root");
    const token = p.TOKEN_SHA256 ? is(p.TOKEN_FILE, p.TOKEN_SHA256) : this.files.has(p.TOKEN_FILE ?? "");
    return (
      shared &&
      this.madeDirs.has(DNS_UPDATER_CONFIG_DIR) &&
      this.modeOf(DNS_UPDATER_CONFIG_DIR, "700 root") === "700 root" &&
      is(p.CONFIG, p.CONFIG_SHA256) &&
      mode(p.CONFIG, "600 root") &&
      token &&
      mode(p.TOKEN_FILE, "600 root") &&
      this.dnsUpdaterTimers.has(p.APP ?? "")
    );
  }

  /**
   * The monitoring section as `MONITORING_SNIPPET` prints it: the stack's files (never its
   * password file or dot-files) in its first folder with a Compose file, then Alloy's destinations.
   */
  private monitoringLines(): string {
    const lines: string[] = [];
    const found = (kind: "monitoring" | "alloy") =>
      (["root", "login"] as const)
        .map((runAs) => addonDir(kind, runAs))
        .find((dir) => this.files.has(`${dir}/compose.yaml`));
    const stack = found("monitoring");
    if (stack !== undefined) {
      lines.push("stack");
      for (const [path, content] of [...this.files].sort(([a], [b]) => a.localeCompare(b))) {
        if (!path.startsWith(`${stack}/`)) continue;
        const name = path.slice(stack.length + 1);
        if (name === GRAFANA_ADMIN_CREDENTIAL || name.split("/").some((part) => part.startsWith("."))) continue;
        lines.push(`file ${name} ${sha256(content)}`);
      }
      if ((this.files.get(`${stack}/${GRAFANA_ADMIN_CREDENTIAL}`) ?? "") !== "") lines.push("credential");
    }
    const alloy = found("alloy");
    if (alloy !== undefined) {
      lines.push(`alloy ${this.files.get(`${alloy}/${ALLOY_DESTINATIONS_FILE}`)?.trim() ?? "grafanaCloud"}`);
      for (const [path, content] of [...this.files].sort(([a], [b]) => a.localeCompare(b))) {
        const name = path.slice(alloy.length + 1);
        if (!path.startsWith(`${alloy}/`) || name.includes("/") || name.startsWith(".")) continue;
        if (ALLOY_SECRET_FILES.some((file) => file === name)) continue;
        lines.push(`alloyfile ${name} ${sha256(content)}`);
      }
      const host = this.files.get(`${alloy}/${ALLOY_POSTGRES_HOST_FILE}`);
      if (host !== undefined) lines.push(`alloypg ${host.trim()}`);
    }
    return lines.join("\n");
  }

  /** `iptables-save`: the given text plus Docker's DOCKER-USER and OpsCrew's chain. */
  private iptablesSave(base: string, rules: FakeWebRules): string {
    const dockerUser = (this.dockerRunning && this.dockerFirewall === "iptables") || rules.dockerUser;
    if (!dockerUser && rules.chain === null) return base;
    const filter = [
      "*filter",
      ...(dockerUser ? [":DOCKER-USER - [0:0]"] : []),
      ...(rules.chain !== null ? [":OPSCREW-WEB - [0:0]"] : []),
      ...(dockerUser ? rules.dockerUserRules : []),
      ...(rules.chain ?? []),
      "COMMIT",
    ];
    return [base, ...filter].filter((line) => line !== "").join("\n");
  }

  private webRulesOk(rules: FakeWebRules, nets: string): boolean {
    const list = nets.split(" ").filter(Boolean);
    const expected = [...list.map((net) => `-A OPSCREW-WEB -s ${net} -j RETURN`), "-A OPSCREW-WEB -j DROP"];
    return (
      rules.chain !== null &&
      rules.chain.join("\n") === expected.join("\n") &&
      JUMPS.every((jump) => rules.dockerUserRules.slice(0, 3).includes(jump))
    );
  }

  /** The web filter's step script (check, apply or verify) removes or rules out the IPv6 table. */
  private removesTable6(p: Record<string, string>): boolean {
    return p.IPV6 === undefined && (this.calls.at(-1)?.script ?? "").includes("nft list table inet opscrew-web");
  }

  private webFilterOk(p: Record<string, string>): boolean {
    const is = (path: string, sum: string | undefined) => {
      const content = this.files.get(path);
      return content !== undefined && sha256(content) === sum;
    };
    return (
      is(WEB_FILTER_SCRIPT, p.SCRIPT_SHA256) &&
      is(WEB_FILTER_UNIT, p.UNIT_SHA256) &&
      is(WEB_FILTER_DROP_IN, p.DROPIN_SHA256) &&
      is(WEB_FILTER_NFT_DROP_IN, p.NFTDROPIN_SHA256) &&
      this.webFilterUnit.enabled &&
      this.webFilterUnit.active &&
      this.webRulesOk(this.web4, p.IPV4 ?? "") &&
      (p.IPV6 !== undefined
        ? this.web6 === webFilterTable6Hash(p.IPV6.split(" "))
        : !this.removesTable6(p) || this.web6 === null)
    );
  }

  private installWebRules(rules: FakeWebRules, nets: string): void {
    rules.chain = [
      ...nets
        .split(" ")
        .filter(Boolean)
        .map((net) => `-A OPSCREW-WEB -s ${net} -j RETURN`),
      "-A OPSCREW-WEB -j DROP",
    ];
    rules.dockerUser = true;
    if (!JUMPS.every((jump) => rules.dockerUserRules.slice(0, 3).includes(jump))) {
      rules.dockerUserRules = [...JUMPS, ...rules.dockerUserRules.filter((line) => !JUMPS.includes(line))];
    }
  }

  private removeWebRules(rules: FakeWebRules): void {
    rules.dockerUserRules = rules.dockerUserRules.filter((line) => !JUMPS.includes(line));
    rules.chain = null;
  }

  // -------------------------------------------------------------------------------------------
  // script handlers

  private check(inPlace: boolean, prev: Record<string, string | boolean> = {}): CommandResult {
    const lines = Object.entries(prev).map(([key, value]) => `prev.${key}=${value}`);
    lines.push(`state=${inPlace ? "in-place" : "change"}`);
    return result(`${lines.join("\n")}\n`);
  }

  /** The settings OpsCrew's file in /etc/sysctl.d sets, by key. */
  private sysctlFile(): Map<string, number> {
    const lines = (this.files.get(SYSCTL_FILE) ?? "").split("\n");
    return new Map(
      lines.flatMap((line) => {
        const match = /^([a-z0-9_.]+) = (\d+)$/.exec(line);
        return match ? [[match[1] as string, Number(match[2])] as const] : [];
      }),
    );
  }

  /** Each `key=value` of the step's settings holds live and in OpsCrew's file. */
  private sysctlOk(settings: string): boolean {
    const file = this.sysctlFile();
    return settings.split(" ").every((setting) => {
      const [key = "", want = ""] = setting.split("=");
      return (this.sysctl.get(key) ?? 0) >= Number(want) && (file.get(key) ?? 0) >= Number(want);
    });
  }

  /** What the read-only part of `tuning.ts` prints of {@link tuned} and its files. */
  private tuningLines(root: boolean): string {
    const lines = [...this.tuned].map(([key, value]) => `live ${key} ${value}`);
    for (const [path, text] of root ? this.files : []) {
      const rows = text.split("\n").filter(Boolean);
      if (path.startsWith(`${TUNING_DIR}/apps/`)) {
        lines.push(...rows.map((row) => `app ${path.slice(TUNING_DIR.length + 6)} ${row}`));
        lines.push(
          ...rows
            .map((row) => row.split(" ")[0] ?? "")
            .filter((key) => !isHostTuningKey(key))
            .map((key) => `unknown ${key}`),
        );
      } else if (path === `${TUNING_DIR}/state`) lines.push(...rows.map((row) => `state ${row}`));
      else if (path === TUNING_SYSCTL_FILE) lines.push(`file sysctl ${sha256(text)}`);
      else if (path === TUNING_MODULES_FILE) lines.push(`file modules ${sha256(text)}`);
      else if (path === TUNING_UNIT_PATH) lines.push(`file unit ${sha256(text)}`, "enabled");
    }
    return [...lines, "done"].join("\n");
  }

  /** `tuning.*`, by the rules the real scripts are tested against (`tuning.test.ts`). */
  private tuningScript(name: string, p: Record<string, string>): CommandResult {
    const facts = parseTuning(this.tuningLines(true));
    if (facts === undefined) throw new Error("fake host: no tuning facts");
    const app = p.APP === "" ? null : (p.APP ?? null);
    const wishes = (p.TUNING ?? "").split(" ").filter(Boolean);
    const desired =
      wishes.length === 0
        ? undefined
        : (Object.fromEntries(wishes.map((wish) => wish.split("="))) as DesiredTuning);
    const { changes, texts } = tuningOutcome(facts, app, desired);
    const files: [string, string | null][] = [
      [`${TUNING_DIR}/state`, texts.state === "" ? null : texts.state],
      [TUNING_SYSCTL_FILE, texts.sysctl],
      [TUNING_MODULES_FILE, texts.modules],
      [TUNING_UNIT_PATH, texts.unit],
      ...(app === null
        ? facts.apps.map((entry): [string, null] => [`${TUNING_DIR}/apps/${entry.app}`, null])
        : [
            [
              `${TUNING_DIR}/apps/${app}`,
              wishes.length === 0 ? null : `${wishes.join("\n").replaceAll("=", " ")}\n`,
            ] as [string, string | null],
          ]),
    ];
    const values = changes.flatMap(({ key, live, before = "", want = "", outcome }) => {
      const value = outcome === "set" ? want : outcome === "back" && live !== "" ? before : live;
      return value === live ? [] : [[key, value] as const];
    });
    if (!name.endsWith("apply")) {
      const ok =
        values.length === 0 &&
        files.every(([path, text]) => (this.files.get(path) ?? null) === text);
      return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
    }
    for (const [key, value] of values) this.tuned.set(key, value);
    for (const [path, text] of files) {
      if (text === null) this.files.delete(path);
      else this.files.set(path, text);
    }
    const left = changes.filter((change) => change.outcome === "left");
    return result(
      left.map((change) => `opscrew.note=${change.key} is ${change.live} now, so it stays.\n`).join(""),
    );
  }

  private verify(ok: boolean, params: Record<string, string>): CommandResult {
    return ok ? result() : fail(params.VERIFY_FAILED ?? "verify failed", 5);
  }

  private sshdConfigOk(params: Record<string, string>): boolean {
    const eff = this.effectiveSshd();
    if (eff.permitrootlogin !== params.ROOT_LOGIN) return false;
    if (params.PASSWORDS_OFF === "true" && eff.passwordauthentication !== "no") return false;
    if (params.KBD_OFF === "true" && eff.kbdinteractiveauthentication !== "no") return false;
    return true;
  }

  private ufwOk(params: Record<string, string>): boolean {
    if (!this.installed("ufw") || !this.ufwActive || this.timers.has("ufw")) return false;
    const words = (value: string | undefined) => (value ?? "").split(" ").filter(Boolean);
    for (const port of words(params.SSH_PORTS)) if (!this.hasRule(`${port}/tcp`)) return false;
    for (const rule of words(params.WEB_ADD)) if (!this.hasRule(rule)) return false;
    for (const rule of words(params.PUBLIC_ADD)) if (!this.hasRule(rule)) return false;
    for (const rule of words(params.PUBLIC_REMOVE)) {
      if (this.ufwRules.some((r) => r.rule === `allow ${rule}` && r.comment === params.PUBLIC_COMMENT))
        return false;
    }
    if (params.WEB !== "true") {
      for (const rule of words(params.WEB_RULES)) {
        if (this.ufwRules.some((r) => r.rule === `allow ${rule}` && r.comment === params.WEB_COMMENT)) return false;
      }
    }
    if (params.DENY_INCOMING === "true" && this.ufwDefaults.incoming === "allow") return false;
    return true;
  }

  private tunnelOk(params: Record<string, string>): boolean {
    const compose = this.files.get(`${params.DIR}/compose.yaml`);
    return (
      Boolean(this.files.get(`${params.DIR}/tunnel.env`)) &&
      this.files.get(`${params.DIR}/tunnel.id`)?.trim() === params.TUNNEL_ID &&
      compose !== undefined &&
      sha256(compose) === params.COMPOSE_SHA256 &&
      this.running(params.PROJECT ?? "")
    );
  }

  private portainerOk(params: Record<string, string>): boolean {
    const compose = this.files.get(`${params.DIR}/compose.yaml`);
    return (
      compose !== undefined &&
      sha256(compose) === params.FINAL_SHA256 &&
      !this.files.has(`${params.DIR}/admin_password`) &&
      this.running(params.PROJECT ?? "")
    );
  }

  private removedOk(params: Record<string, string>): boolean {
    const project = params.PROJECT ?? "";
    if ([...this.files.keys()].some((path) => path.startsWith(`${params.DIR}/`))) return false;
    if (this.running(project)) return false;
    if (params.DELETE_DATA === "true" && (this.volumes.get(project) ?? 0) > 0) return false;
    return true;
  }

  private handle(name: string, p: Record<string, string>, root: boolean, input: string): CommandResult {
    switch (name) {
      case "privilege":
        if (this.login === "root") return result("root\n");
        if (this.sudo === "nopasswd") return result("sudo\n");
        if (this.dockerAccess) return result("docker\n");
        return result(this.sudo === "password" ? "sudo-password\n" : "none\n");
      case "inspect":
        return result(this.inspection(root));
      case "tuning.inspect":
        return result(`${this.tuningLines(root)}\n`);
      case "runners.inspect":
        return result(this.runnersInspection());
      case "record.read":
        return result(this.files.get(RECORD_PATH) ?? "");
      case "record.write":
        this.files.set(RECORD_PATH, p.RECORD ?? "");
        return result();
      case "apps.read":
        return result(this.appRecordLines());
    }
    const loginAddon = /^(portainer|tunnel-connector|beszel|alloy)\./.test(name);
    if (!root && !(loginAddon && p.RUN_AS === "login")) {
      return result("", 1, "Permission denied\n");
    }
    const deadMan = /^deadman\.(arm|cancel|trigger)\.(sshd|ufw|ssh-firewall|server-firewall|private-interface)$/.exec(name);
    if (deadMan?.[1] && deadMan[2]) return this.deadMan(deadMan[1], deadMan[2], p);
    switch (name) {
      // docker
      case "docker.check": {
        const ok =
          this.dockerMajor() >= Number(p.MIN_MAJOR) &&
          this.dockerAtLeast(p.MIN_VERSION) &&
          this.installed("docker-compose-plugin") &&
          this.installed("docker-buildx-plugin") &&
          this.dockerRunning;
        return this.check(ok, {
          engine: this.packages.get("docker-ce") ?? "absent",
          repository: [...this.files.keys()].some((f) => f.startsWith("/etc/apt/sources.list.d/docker")) ? "present" : "absent",
        });
      }
      case "docker.apply": {
        if (this.os.id !== p.DISTRO) return fail(`This server no longer runs ${p.DISTRO}; inspect it again.`);
        if (![...this.files.keys()].some((f) => f.startsWith("/etc/apt/sources.list.d/docker"))) {
          this.files.set(
            "/etc/apt/sources.list.d/docker.sources",
            `Types: deb\nURIs: https://download.docker.com/linux/${p.DISTRO}\nSuites: ${this.os.codename}\nComponents: stable\nArchitectures: ${this.arch}\nSigned-By: /etc/apt/keyrings/docker.asc\n`,
          );
          this.packages.set("ca-certificates", "20240203");
          this.packages.set("curl", "8.5.0");
        }
        const version = `5:${this.dockerRepoMajor}.0.1-1~${this.os.id}.${this.os.versionId}~${this.os.codename}`;
        for (const pkg of (p.PACKAGES ?? "").split(" ")) this.packages.set(pkg, pkg === "docker-ce" ? version : "1.0");
        this.dockerRunning = true;
        if (this.dockerRepoMajor < Number(p.MIN_MAJOR)) {
          return fail(`Docker's repository did not offer Docker Engine ${p.MIN_MAJOR} or newer for this release.`);
        }
        if (!this.dockerAtLeast(p.MIN_VERSION)) return fail(`Docker Engine is still older than ${p.MIN_VERSION}`);
        return result();
      }
      case "docker.verify":
        return this.verify(
          this.dockerMajor() >= Number(p.MIN_MAJOR) && this.dockerAtLeast(p.MIN_VERSION) && this.installed("docker-compose-plugin") && this.dockerRunning,
          p,
        );

      // deploy user and the apps' deploy keys
      case "deploy-user.check":
        return this.check(this.deployUserOk(), {
          existed: this.users.has("deploy"),
          dockerGroup: this.users.get("deploy")?.groups.includes("docker") ?? false,
        });
      case "deploy-user.apply": {
        if (!this.group("docker")) return fail("The docker group is missing; Docker must be installed first.");
        let deploy = this.users.get("deploy");
        if (deploy === undefined) {
          deploy = { uid: 1001, password: false, keys: [], groups: ["deploy"] };
          this.users.set("deploy", deploy);
        }
        if (!deploy.groups.includes("docker")) deploy.groups.push("docker");
        return result();
      }
      case "deploy-user.verify":
        return this.verify(this.deployUserOk(), p);
      case "deploy-key.check":
        return this.check(this.deployKeysOk(p.KEYS_SHA256 ?? ""));
      case "deploy-key.apply": {
        const deploy = this.users.get("deploy");
        if (deploy === undefined) return fail("The deploy user is missing; OpsCrew creates it first.");
        // Exactly the planned keys: older keys and removed apps' keys are revoked; the check's stays.
        deploy.keys = [
          ...Buffer.from(p.KEYS_B64 ?? "", "base64").toString("utf8").trimEnd().split("\n"),
          ...deploy.keys.filter((key) => CHECK_LINE.test(key)),
        ];
        return result();
      }
      case "deploy-key.verify":
        return this.verify(this.deployKeysOk(p.KEYS_SHA256 ?? ""), p);
      case "deploy-user.undo.check":
        return this.check(!this.users.has("deploy"), { existed: this.users.has("deploy") });
      case "deploy-user.undo.apply":
        this.users.delete("deploy");
        return result();
      case "deploy-user.undo.verify":
        return this.verify(!this.users.has("deploy"), p);

      // sshd
      case "sshd.check":
        return this.check(this.sshdConfigOk(p) && this.dropInOk(p) && !this.timers.has("sshd"), {
          dropIn: this.files.has(SSHD_DROP_IN) ? "present" : "absent",
          permitRootLogin: this.effectiveSshd().permitrootlogin ?? "",
          passwordAuthentication: this.effectiveSshd().passwordauthentication ?? "",
        });
      case "sshd.apply": {
        const current = this.files.get(SSHD_DROP_IN);
        if (current !== undefined && !this.files.has(SSHD_BACKUP) && !current.startsWith(SSHD_HEADER)) {
          this.files.set(SSHD_BACKUP, current);
        }
        this.files.set(SSHD_DROP_IN, Buffer.from(p.DROPIN_B64 ?? "", "base64").toString("utf8"));
        if (this.sshdTestFails) {
          this.timers.get("sshd")?.();
          return fail("The new SSH settings did not pass sshd -t, so OpsCrew put the previous ones back.", 4);
        }
        if (!this.sshdConfigOk(p)) {
          this.timers.get("sshd")?.();
          return fail("Another SSH setting takes precedence over the file OpsCrew writes.", 4);
        }
        this.sshdReloads += 1;
        return result();
      }
      case "sshd.verify":
        return this.verify(this.sshdConfigOk(p) && this.dropInOk(p) && !this.timers.has("sshd"), p);
      case "sshd.undo.check": {
        const backup = this.files.get(SSHD_BACKUP);
        const done = backup !== undefined ? this.files.get(SSHD_DROP_IN) === backup : !this.files.has(SSHD_DROP_IN);
        return this.check(done && !this.timers.has("sshd"), { dropIn: this.files.has(SSHD_DROP_IN) ? "present" : "absent" });
      }
      case "sshd.undo.apply": {
        const backup = this.files.get(SSHD_BACKUP);
        if (backup !== undefined) this.files.set(SSHD_DROP_IN, backup);
        else this.files.delete(SSHD_DROP_IN);
        this.sshdReloads += 1;
        return result();
      }
      case "sshd.undo.verify": {
        const backup = this.files.get(SSHD_BACKUP);
        const done = backup !== undefined ? this.files.get(SSHD_DROP_IN) === backup : !this.files.has(SSHD_DROP_IN);
        return this.verify(done && !this.timers.has("sshd"), p);
      }

      // ssh-firewall (a runner machine's port 22 only from the named sources)
      case "ssh-firewall.check":
      case "ssh-firewall.verify": {
        const is = (path: string, sum: string | undefined) => {
          const content = this.files.get(path);
          return content !== undefined && sha256(content) === sum;
        };
        const ok =
          this.nftInstalled &&
          is(SSH_FIREWALL_RULES, p.RULES_SHA256) &&
          is(SSH_FIREWALL_UNIT, p.UNIT_SHA256) &&
          this.sshFirewall.enabled &&
          this.sshFirewall.table === p.LISTING &&
          !this.timers.has("ssh-firewall");
        return name.endsWith("check")
          ? this.check(ok, { table: this.sshFirewall.table === null ? "absent" : "present" })
          : this.verify(ok, p);
      }
      case "ssh-firewall.install.apply":
        this.nftInstalled = true;
        return result();
      case "ssh-firewall.apply": {
        if (!this.nftInstalled) return fail("The nft command (from the nftables package) is not installed.");
        if (this.sshClient?.address !== p.FROM) {
          return fail(`OpsCrew now connects from ${this.sshClient?.address ?? "an address it could not read"}, not from ${p.FROM} as when the plan was made, so it did not turn the SSH firewall on.`, 4);
        }
        const decode = (value: string | undefined) => Buffer.from(value ?? "", "base64").toString("utf8");
        this.files.set(SSH_FIREWALL_RULES, decode(p.RULES_B64));
        this.files.set(SSH_FIREWALL_UNIT, decode(p.UNIT_B64));
        // Loading the rules gives the table nft then lists.
        this.sshFirewall = { table: p.LISTING ?? "", enabled: true };
        return result();
      }
      case "ssh-firewall.remove.check":
      case "ssh-firewall.remove.verify": {
        const ok =
          this.sshFirewall.table === null &&
          !this.files.has(SSH_FIREWALL_RULES) &&
          !this.files.has(SSH_FIREWALL_UNIT);
        return name.endsWith("check")
          ? this.check(ok, { table: this.sshFirewall.table === null ? "absent" : "present" })
          : this.verify(ok, p);
      }
      case "ssh-firewall.remove.apply":
        this.files.delete(SSH_FIREWALL_UNIT);
        this.files.delete(SSH_FIREWALL_RULES);
        this.sshFirewall = { table: null, enabled: false };
        return result();

      // server-firewall (in-place update of /etc/opscrew/firewall.nft & firewall-networks.json)
      case "server-firewall.networks.read": {
        const content = this.files.get(SERVER_FIREWALL_NETWORKS_FILE);
        return content === undefined ? result("absent\n") : result(`present\n${content}`);
      }
      case "server-firewall.check":
      case "server-firewall.verify": {
        const is = (path: string, sum: string | undefined) => {
          const content = this.files.get(path);
          return content !== undefined && sha256(content) === sum;
        };
        const ok =
          this.nftInstalled &&
          is(SERVER_FIREWALL_RULES, p.RULES_SHA256) &&
          is(SERVER_FIREWALL_NETWORKS_FILE, p.NETWORKS_SHA256) &&
          this.serverFirewall.table === p.LISTING &&
          !this.timers.has("server-firewall");
        return name.endsWith("check")
          ? this.check(ok, {
              rules: this.files.has(SERVER_FIREWALL_RULES) ? "present" : "absent",
              networks: this.files.has(SERVER_FIREWALL_NETWORKS_FILE) ? "present" : "absent",
            })
          : this.verify(ok, p);
      }
      // private-interface
      case "private-interface.check":
      case "private-interface.verify": {
        const ok = this.privateInterfaces.get(p.MAC ?? "") === p.ADDRESS;
        return name === "private-interface.check" ? this.check(ok, {}) : this.verify(ok, p);
      }
      case "private-interface.apply": {
        if (!this.privateInterfaces.has(p.MAC ?? "")) {
          return fail(`The private network's interface (${p.MAC}) did not show up on this server.`);
        }
        this.files.set(p.FILE ?? "", Buffer.from(p.FILE_B64 ?? "", "base64").toString("utf8"));
        this.fileModes.set(p.FILE ?? "", "0:0:600");
        this.privateInterfaces.set(p.MAC ?? "", p.ADDRESS ?? "");
        return result();
      }

      case "server-firewall.apply": {
        if (!this.nftInstalled) return fail("The nft command (from the nftables package) is not installed.");
        if (!this.serverFirewall.unitInstalled) {
          return fail(`${SERVER_FIREWALL_SERVICE} is not installed on this server.`);
        }
        const decode = (value: string | undefined) => Buffer.from(value ?? "", "base64").toString("utf8");
        this.files.set(SERVER_FIREWALL_RULES, decode(p.RULES_B64));
        this.fileModes.set(SERVER_FIREWALL_RULES, "0:0:600");
        this.serverFirewall.table = p.LISTING ?? "";
        this.serverFirewall.reloads += 1;
        this.files.set(SERVER_FIREWALL_NETWORKS_FILE, decode(p.NETWORKS_B64));
        this.fileModes.set(SERVER_FIREWALL_NETWORKS_FILE, "0:0:600");
        return result();
      }

      // ufw
      // web-filter
      case "web-filter.check":
        return this.check(this.webFilterOk(p), { installed: this.files.has(WEB_FILTER_SCRIPT) });
      case "web-filter.verify":
        return this.verify(this.webFilterOk(p), p);
      case "web-filter.apply": {
        const daemon = this.files.get(DOCKER_DAEMON_JSON_PATH) ?? "";
        if (this.dockerFirewall === "nftables" || /"firewall-backend"\s*:\s*"nftables"/.test(daemon)) {
          return fail("Docker is set to its nftables firewall backend.");
        }
        const decode = (value: string | undefined) => Buffer.from(value ?? "", "base64").toString("utf8");
        this.files.set(WEB_FILTER_SCRIPT, decode(p.SCRIPT_B64));
        this.files.set(WEB_FILTER_UNIT, decode(p.UNIT_B64));
        this.installWebRules(this.web4, p.IPV4 ?? "");
        if (p.IPV6 !== undefined) {
          if (!this.nftInstalled) return fail("opscrew-web-filter: nft is not installed.");
          this.web6 = webFilterTable6Hash(p.IPV6.split(" "));
        }
        this.files.set(WEB_FILTER_DROP_IN, decode(p.DROPIN_B64));
        this.files.set(WEB_FILTER_NFT_DROP_IN, decode(p.NFTDROPIN_B64));
        if (this.removesTable6(p)) this.web6 = null;
        this.webFilterUnit = { enabled: true, active: true };
        this.webFilterLog.push(`install ${p.IPV4}`);
        return result();
      }
      case "web-filter.install.apply":
        this.nftInstalled = true;
        return result();
      case "web-filter.remove.check":
      case "web-filter.remove.verify": {
        const ok =
          !this.files.has(WEB_FILTER_SCRIPT) &&
          !this.files.has(WEB_FILTER_UNIT) &&
          !this.files.has(WEB_FILTER_DROP_IN) &&
          !this.files.has(WEB_FILTER_NFT_DROP_IN) &&
          this.web4.chain === null &&
          this.web6 === null;
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "web-filter.remove.apply":
        this.files.delete(WEB_FILTER_DROP_IN);
        this.webFilterUnit = { enabled: false, active: false };
        this.removeWebRules(this.web4);
        this.web6 = null;
        this.files.delete(WEB_FILTER_NFT_DROP_IN);
        this.files.delete(WEB_FILTER_UNIT);
        this.files.delete(WEB_FILTER_SCRIPT);
        this.webFilterLog.push("remove");
        return result();

      // dns-updater (a home app's address updater)
      case "dns-updater.check":
        return this.check(this.dnsUpdaterOk(p), {
          installed: this.files.has(DNS_UPDATER_SCRIPT),
          instance: this.files.has(p.CONFIG ?? ""),
        });
      case "dns-updater.verify": {
        if (!this.dnsUpdaterOk(p)) return this.verify(false, p);
        const state = JSON.parse(this.files.get(p.STATE_FILE ?? "") ?? "{}") as { lastSuccess?: string; lastError?: { code: string } };
        return state.lastSuccess !== undefined
          ? result()
          : fail(`The address updater's first run failed: ${state.lastError?.code ?? "no run"}, then run the command again.`, 5);
      }
      case "dns-updater.packages.apply":
        if (!root) throw new Error("fake host: dns-updater.packages.apply must run as root");
        for (const name of (p.PACKAGES ?? "").split(" ").filter(Boolean)) this.packages.set(name, "1.0");
        return result();
      case "dns-updater.apply": {
        if (!root) throw new Error("fake host: dns-updater.apply must run as root");
        const tokenPath = p.TOKEN_FILE ?? "";
        let token = "";
        if (p.TOKEN_SHA256) {
          token = (input ?? "").split("\n")[0] ?? "";
          if (!/^[\x21-\x7e]{40,255}$/.test(token)) return fail("No valid updater token arrived on standard input, so the address updater was not set up. Nothing was changed.");
          if (sha256(token) !== p.TOKEN_SHA256) return fail("The updater token that arrived on standard input is not the one the plan names, so it was not written. Nothing was changed.");
        }
        if (token === "" && !this.files.has(tokenPath)) return fail(`No updater token arrived on standard input, and the server has none for ${p.APP}. Nothing was changed.`);
        for (const tool of ["curl", "jq"]) if (!this.installed(tool)) return fail(`${tool} is not installed, so the address updater cannot run. Nothing was changed.`);
        const decode = (value: string | undefined) => Buffer.from(value ?? "", "base64").toString("utf8");
        const version = Number(/^# opscrew-dns-updater version (\d+)$/.exec((this.files.get(DNS_UPDATER_SCRIPT) ?? "").split("\n")[1] ?? "")?.[1] ?? 0);
        if (version < Number(p.VERSION) || (version === Number(p.VERSION) && sha256(this.files.get(DNS_UPDATER_SCRIPT) ?? "") !== p.SCRIPT_SHA256)) {
          this.files.set(DNS_UPDATER_SCRIPT, decode(p.SCRIPT_B64));
          this.files.set(DNS_UPDATER_SERVICE_UNIT, decode(p.SERVICE_B64));
          this.files.set(DNS_UPDATER_TIMER_UNIT, decode(p.TIMER_B64));
          for (const path of [DNS_UPDATER_SCRIPT, DNS_UPDATER_SERVICE_UNIT, DNS_UPDATER_TIMER_UNIT]) this.updaterModes.delete(path);
        }
        this.madeDirs.add(DNS_UPDATER_CONFIG_DIR);
        this.updaterModes.delete(DNS_UPDATER_CONFIG_DIR);
        this.files.set(p.CONFIG ?? "", decode(p.CONFIG_B64));
        this.updaterModes.delete(p.CONFIG ?? "");
        if (token !== "") this.files.set(tokenPath, token);
        this.updaterModes.delete(tokenPath);
        this.dnsUpdaterTimers.add(p.APP ?? "");
        // The run right after: its result is in the state.
        const error = this.dnsUpdaterRunError;
        this.files.set(
          p.STATE_FILE ?? "",
          JSON.stringify({
            schemaVersion: 1,
            version: Number(p.VERSION),
            lastRun: "2026-11-20T10:04:12Z",
            ...(error === undefined ? { lastSuccess: "2026-11-20T10:04:12Z" } : { lastError: { at: "2026-11-20T10:04:12Z", code: error } }),
            seen: { ipv4: null, ipv6: null },
            records: { ipv4: null, ipv6: null },
          }),
        );
        return result();
      }
      case "dns-updater.remove.check":
      case "dns-updater.remove.verify": {
        const apps = (p.APPS ?? "").split(" ").filter(Boolean);
        const others = this.dnsUpdaterApps().some((app) => !apps.includes(app));
        const ok =
          apps.every(
            (app) =>
              !this.files.has(`${DNS_UPDATER_CONFIG_DIR}/${app}.json`) &&
              !this.files.has(`${DNS_UPDATER_CONFIG_DIR}/${app}.token`) &&
              !this.files.has(`${DNS_UPDATER_STATE_DIR}/${app}/state.json`) &&
              !this.dnsUpdaterTimers.has(app),
          ) &&
          (p.SHARED !== "true" || others || (!this.files.has(DNS_UPDATER_SCRIPT) && !this.files.has(DNS_UPDATER_SERVICE_UNIT) && !this.files.has(DNS_UPDATER_TIMER_UNIT) && !this.madeDirs.has(DNS_UPDATER_CONFIG_DIR)));
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "dns-updater.remove.apply": {
        if (!root) throw new Error("fake host: dns-updater.remove.apply must run as root");
        const apps = (p.APPS ?? "").split(" ").filter(Boolean);
        for (const app of apps) {
          this.dnsUpdaterTimers.delete(app);
          this.files.delete(`${DNS_UPDATER_CONFIG_DIR}/${app}.json`);
          this.files.delete(`${DNS_UPDATER_CONFIG_DIR}/${app}.token`);
          this.files.delete(`${DNS_UPDATER_STATE_DIR}/${app}/state.json`);
        }
        if (p.SHARED === "true" && this.dnsUpdaterApps().every((app) => apps.includes(app))) {
          for (const path of [DNS_UPDATER_SCRIPT, DNS_UPDATER_SERVICE_UNIT, DNS_UPDATER_TIMER_UNIT]) this.files.delete(path);
          for (const path of [...this.files.keys()]) if (path.startsWith(`${DNS_UPDATER_CONFIG_DIR}/`)) this.files.delete(path);
          this.madeDirs.delete(DNS_UPDATER_CONFIG_DIR);
        }
        return result();
      }

      // network (the app's private WireGuard network)
      case "network.inspect":
        return result(
          sectionsOutput([
            ["network", this.networkStateText(), 0],
            ["ufw-added", this.installed("ufw") ? this.ufwAdded() : "", this.installed("ufw") ? 0 : 127],
            ["apps", this.appRecordLines(), 0],
            ["uptime-report", this.uptimeReportLines(true), 0],
            ["game-agent-bounds", this.gameAgentBoundsLines(), 0],
          ]),
        );
      case "game-agent.install.check":
      case "game-agent.install.verify": {
        const content = this.files.get(p.TARGET ?? "");
        const mode = this.fileModes.get(p.TARGET ?? "") ?? "0:0:644";
        const ok = content !== undefined && sha256(content) === p.EXPECTED_SHA && mode === "0:0:644";
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "game-agent.install.apply": {
        const decoded = Buffer.from(p.BOUNDS_B64 ?? "", "base64").toString("utf8");
        if (sha256(decoded) !== p.EXPECTED_SHA) {
          return fail("Decoded bounds manifest SHA-256 did not match approved hash.");
        }
        this.files.set(p.TARGET ?? "", decoded);
        this.fileModes.set(p.TARGET ?? "", "0:0:644");
        return result();
      }
      case "game-agent.remove.check":
      case "game-agent.remove.verify": {
        const prefix = `${p.APP_BOUNDS_DIR ?? ""}/`;
        const gone = ![...this.files.keys()].some((k) => k === p.TARGET || k.startsWith(prefix));
        return name.endsWith("check") ? this.check(gone) : this.verify(gone, p);
      }
      case "game-agent.remove.apply": {
        const prefix = `${p.APP_BOUNDS_DIR ?? ""}/`;
        for (const k of [...this.files.keys()]) {
          if (k === p.TARGET || k.startsWith(prefix)) {
            this.files.delete(k);
            this.fileModes.delete(k);
          }
        }
        return result();
      }
      case "copy-control.install.check":
      case "copy-control.install.verify": {
        const content = this.files.get(p.SCRIPT_PATH ?? "");
        const mode = this.fileModes.get(p.SCRIPT_PATH ?? "") ?? "0:0:755";
        const scriptOk =
          content !== undefined && sha256(content) === p.SCRIPT_SHA256 && mode === "0:0:755";
        const deploy = this.users.get("deploy");
        const comment = new RegExp((p.KEY_RE ?? "").replace("[[:space:]]", "\\s"));
        const ours = (key: string) => comment.test(key);
        const blob = p.KEY_BLOB ?? "";
        const line = p.LINE ?? "";
        const extraBlob =
          deploy !== undefined &&
          blob !== "" &&
          deploy.keys.some((key) => key !== line && key.includes(blob));
        const keyOk =
          deploy !== undefined &&
          deploy.keys.filter(ours).length === 1 &&
          deploy.keys.includes(line) &&
          !extraBlob;
        const ok = scriptOk && keyOk;
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "copy-control.install.apply": {
        const deploy = this.users.get("deploy");
        if (deploy === undefined) return fail("The deploy user is missing; OpsCrew creates it first.");
        const decoded = Buffer.from(p.SCRIPT_B64 ?? "", "base64").toString("utf8");
        if (sha256(decoded) !== p.SCRIPT_SHA256) {
          return fail("Decoded copy-control script SHA-256 did not match approved hash.");
        }
        const comment = new RegExp((p.KEY_RE ?? "").replace("[[:space:]]", "\\s"));
        const others = deploy.keys.filter((key) => !comment.test(key));
        const blob = p.KEY_BLOB ?? "";
        if (blob !== "" && others.some((key) => key.includes(blob))) {
          return fail(
            "The copy-control public key already appears on another line of authorized_keys without this app's forced command.",
          );
        }
        this.files.set(p.SCRIPT_PATH ?? COPY_CONTROL_SCRIPT, decoded);
        this.fileModes.set(p.SCRIPT_PATH ?? COPY_CONTROL_SCRIPT, "0:0:755");
        deploy.keys = [...others, p.LINE ?? ""];
        return result();
      }
      case "copy-control.remove.check":
      case "copy-control.remove.verify": {
        const deploy = this.users.get("deploy");
        const comment = new RegExp((p.KEY_RE ?? "").replace("[[:space:]]", "\\s"));
        const keyGone = deploy === undefined || !deploy.keys.some((key) => comment.test(key));
        const scriptGone =
          p.REMOVE_SCRIPT !== "yes" || !this.files.has(p.SCRIPT_PATH ?? COPY_CONTROL_SCRIPT);
        const ok = keyGone && scriptGone;
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "copy-control.remove.apply": {
        const deploy = this.users.get("deploy");
        const comment = new RegExp((p.KEY_RE ?? "").replace("[[:space:]]", "\\s"));
        if (deploy !== undefined) {
          deploy.keys = deploy.keys.filter((key) => !comment.test(key));
        }
        if (p.REMOVE_SCRIPT === "yes") {
          this.files.delete(p.SCRIPT_PATH ?? COPY_CONTROL_SCRIPT);
          this.fileModes.delete(p.SCRIPT_PATH ?? COPY_CONTROL_SCRIPT);
        }
        return result();
      }
      case "network.check":
        return this.check(this.networkOk(p));
      case "network.verify":
        return this.verify(this.networkOk(p), p);
      case "network.apply":
        return this.networkApply(p, input);
      case "network-filter.check":
        return this.check(this.networkFilterOk(p));
      case "network-filter.verify":
        return this.verify(this.networkFilterOk(p), p);
      case "network-filter.apply": {
        if (this.dockerFirewall === "nftables") {
          return fail("Docker is set to its nftables firewall backend (/etc/docker/daemon.json), which has no DOCKER-USER chain, so OpsCrew's network filter cannot work.");
        }
        const decode = (value: string | undefined) => Buffer.from(value ?? "", "base64").toString("utf8");
        const script = decode(p.SCRIPT_B64);
        this.files.set(p.SCRIPT ?? "", script);
        this.files.set(p.UNIT_FILE ?? "", decode(p.UNIT_B64));
        this.files.set(p.DROP_IN ?? "", decode(p.DROPIN_B64));
        const chain = `OPSCREW-${p.IFACE}`;
        this.networkFilters.set(p.IFACE ?? "", {
          enabled: true,
          active: true,
          jump: true,
          rules: filterRules(script).map((spec) => `-A ${chain} ${spec}`),
        });
        this.wireguardLog.push(`filter ${p.IFACE}`);
        return result();
      }
      case "network-filter.remove.check":
        return this.check(this.networkFilterRemovedOk(p));
      case "network-filter.remove.verify":
        return this.verify(this.networkFilterRemovedOk(p), p);
      case "network-filter.remove.apply":
        this.files.delete(p.DROP_IN ?? "");
        this.files.delete(p.SCRIPT ?? "");
        this.networkFilters.delete(p.IFACE ?? "");
        if (!this.otherFilters(p)) this.files.delete(p.UNIT_FILE ?? "");
        this.wireguardLog.push(`remove filter ${p.IFACE}`);
        return result();

      case "admin-ports.check":
        return this.check(this.adminPortsOk(p));
      case "admin-ports.verify":
        return this.verify(this.adminPortsOk(p), p);
      case "admin-ports.apply": {
        const want = (p.WANT ?? "").split(";").filter(Boolean);
        const own = this.adminPortRules(p);
        const add = p.CLOSING === "true" ? [] : want.filter((one) => !own.some((rule) => rule.rule === `allow ${one}`));
        if (add.length > 0) {
          if (!this.installed("ufw") || !this.ufwActive) return fail("ufw is off on this server, so nothing keeps everyone else away from the admin page. Nothing was changed.");
          if (this.ufwDefaults.incoming === "allow") return fail("ufw does not deny incoming traffic by default on this server, so everyone can reach the admin page. Nothing was changed.");
        }
        this.ufwRules = this.ufwRules.filter((rule) => !own.includes(rule) || want.some((one) => rule.rule === `allow ${one}`));
        for (const rule of add) {
          if (!this.hasRule(rule)) this.ufwRules.push({ rule: `allow ${rule}`, comment: p.COMMENT ?? null });
        }
        this.ufwLog.push(`admin pages ${want.length}`);
        return result(p.SAY_UFW_OFF === "true" && !this.ufwActive ? "opscrew.note=The firewall ufw is off on this server.\n" : "");
      }

      case "public-ssh.check":
        return this.check(this.publicSshOk(p));
      case "public-ssh.verify":
        return this.verify(this.publicSshOk(p), p);
      case "public-ssh.apply": {
        if (!this.installed("ufw")) return fail("ufw is not installed, so OpsCrew cannot change who reaches SSH.");
        const want = (p.WANT ?? "").split(";").filter(Boolean);
        if (p.OPEN === "true") {
          for (const rule of want) {
            if (!this.hasRule(rule)) this.ufwRules.push({ rule: `allow ${rule}`, comment: p.SSH_COMMENT ?? null });
          }
        } else {
          if (!this.ufwActive) return fail("ufw is off on this server, so closing public SSH in it would change nothing.");
          if (!this.hasRule(p.NETWORK_RULE ?? "")) {
            return fail(`SSH is not open on the private network's interface ${p.IFACE}, so OpsCrew does not close public SSH. Run opscrew provision to set the network up first.`);
          }
        }
        const extra = this.publicSshExtra(p).map((rule) => rule.rule);
        this.ufwRules = this.ufwRules.filter((rule) => !extra.includes(rule.rule));
        this.ufwLog.push(p.OPEN === "true" ? "open public ssh" : "close public ssh");
        return result();
      }

      case "network.remove.check":
        return this.check(this.networkRemovedOk(p));
      case "network.remove.verify":
        return this.verify(this.networkRemovedOk(p), p);
      case "network.remove.apply": {
        const iface = p.IFACE ?? "";
        this.wireguard.delete(iface);
        this.files.delete(p.CONFIG ?? "");
        this.files.delete(p.KEY_FILE ?? "");
        const sshRule = new RegExp(`^allow in on ${iface} to any port \\d+ proto tcp$`);
        this.ufwRules = this.ufwRules.filter(
          (r) =>
            !(r.rule === `allow ${p.PORT}/udp` && r.comment === p.UDP_COMMENT) &&
            !(sshRule.test(r.rule) && r.comment === p.SSH_COMMENT) &&
            !this.staleLocalRules(p).includes(r),
        );
        if (p.DROPIN_B64) this.files.set(p.DROP_IN ?? "", Buffer.from(p.DROPIN_B64, "base64").toString("utf8"));
        else this.files.delete(p.DROP_IN ?? "");
        this.wireguardLog.push(`remove ${iface}`);
        return result();
      }

      case "ufw.install.apply":
        if (!this.installed("ufw")) {
          this.packages.set("ufw", "0.36.2");
          this.ufwLog.push("install");
        }
        return result();
      case "ufw.check":
        return this.check(this.ufwOk(p), {
          installed: this.installed("ufw"),
          active: this.ufwActive,
          rules: this.ufwRules.map((rule) => rule.rule).join(","),
          defaultIncoming: this.installed("ufw") ? this.ufwDefaults.incoming : "",
          defaultOutgoing: this.installed("ufw") ? this.ufwDefaults.outgoing : "",
          defaultRouted: this.installed("ufw") ? this.ufwDefaults.routed : "",
        });
      case "ufw.apply": {
        if (!this.installed("ufw")) return fail("ufw is not installed.");
        const words = (value: string | undefined) => (value ?? "").split(" ").filter(Boolean);
        for (const port of words(p.SSH_PORTS)) {
          if (!this.hasRule(`${port}/tcp`)) {
            this.ufwRules.push({ rule: `allow ${port}/tcp`, comment: p.SSH_COMMENT ?? null });
            this.ufwLog.push(`allow ${port}/tcp`);
          }
        }
        for (const rule of words(p.WEB_ADD)) {
          if (!this.hasRule(rule)) {
            this.ufwRules.push({ rule: `allow ${rule}`, comment: p.WEB_COMMENT ?? null });
            this.ufwLog.push(`allow ${rule}`);
          }
        }
        for (const rule of words(p.PUBLIC_ADD)) {
          if (!this.hasRule(rule)) {
            this.ufwRules.push({ rule: `allow ${rule}`, comment: p.PUBLIC_COMMENT ?? null });
            this.ufwLog.push(`allow ${rule}`);
          }
        }
        for (const rule of words(p.PUBLIC_REMOVE)) {
          const before = this.ufwRules.length;
          this.ufwRules = this.ufwRules.filter(
            (r) => !(r.rule === `allow ${rule}` && r.comment === p.PUBLIC_COMMENT),
          );
          if (this.ufwRules.length !== before) this.ufwLog.push(`delete allow ${rule}`);
        }
        if (p.WEB !== "true") {
          for (const rule of words(p.WEB_RULES)) {
            const before = this.ufwRules.length;
            this.ufwRules = this.ufwRules.filter((r) => !(r.rule === `allow ${rule}` && r.comment === p.WEB_COMMENT));
            if (this.ufwRules.length !== before) this.ufwLog.push(`delete allow ${rule}`);
          }
        }
        if (p.DENY_INCOMING === "true" && this.ufwDefaults.incoming === "allow") {
          this.ufwDefaults = { ...this.ufwDefaults, incoming: "deny" };
          this.ufwLog.push("default deny incoming");
        }
        if (p.ENABLE === "true" && !this.ufwActive) {
          this.ufwDefaults = { ...this.ufwDefaults, incoming: "deny", outgoing: "allow" };
          this.ufwActive = true;
          this.ufwLog.push("enable");
        }
        return result();
      }
      case "ufw.verify":
        return this.verify(this.ufwOk(p), p);
      case "ufw.undo.check":
      case "ufw.undo.verify": {
        const removeRules = (p.REMOVE_RULES ?? "").split(" ").filter(Boolean);
        const ok =
          !this.installed("ufw") ||
          (!removeRules.some((rule) => this.hasRule(rule)) &&
            !(p.DISABLE === "true" && this.ufwActive) &&
            !(p.DEFAULT_INCOMING && p.DEFAULT_INCOMING !== this.ufwDefaults.incoming) &&
            !(p.DEFAULT_OUTGOING && p.DEFAULT_OUTGOING !== this.ufwDefaults.outgoing) &&
            !(p.DEFAULT_ROUTED && p.DEFAULT_ROUTED !== this.ufwDefaults.routed) &&
            !this.timers.has("ufw"));
        return name.endsWith("check") ? this.check(ok, { active: this.ufwActive }) : this.verify(ok, p);
      }
      // An app's teardown closes its own public ports (feature 094), and the web ports with the last
      // website (108): only rules under OpsCrew's comments.
      case "ufw.teardown.check":
      case "ufw.teardown.verify": {
        const stays = (rules: string | undefined, comment: string | undefined) =>
          (rules ?? "")
            .split(" ")
            .filter(Boolean)
            .some((rule) =>
              this.ufwRules.some((r) => r.rule === `allow ${rule}` && r.comment === comment),
            );
        const ok =
          !this.installed("ufw") ||
          (!stays(p.PUBLIC_REMOVE, p.PUBLIC_COMMENT) && !stays(p.WEB_REMOVE, p.WEB_COMMENT));
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "ufw.teardown.apply": {
        for (const [rules, comment] of [
          [p.PUBLIC_REMOVE, p.PUBLIC_COMMENT],
          [p.WEB_REMOVE, p.WEB_COMMENT],
        ]) {
          for (const rule of (rules ?? "").split(" ").filter(Boolean)) {
            const before = this.ufwRules.length;
            this.ufwRules = this.ufwRules.filter(
              (r) => !(r.rule === `allow ${rule}` && r.comment === comment),
            );
            if (this.ufwRules.length < before) this.ufwLog.push(`delete allow ${rule}`);
          }
        }
        return result();
      }
      case "ufw.undo.apply": {
        for (const rule of (p.REMOVE_RULES ?? "").split(" ").filter(Boolean)) {
          this.ufwRules = this.ufwRules.filter((r) => r.rule !== `allow ${rule}`);
          this.ufwLog.push(`delete allow ${rule}`);
        }
        if (p.DEFAULT_INCOMING) this.ufwDefaults.incoming = p.DEFAULT_INCOMING;
        if (p.DEFAULT_OUTGOING) this.ufwDefaults.outgoing = p.DEFAULT_OUTGOING;
        if (p.DEFAULT_ROUTED) this.ufwDefaults.routed = p.DEFAULT_ROUTED;
        if (p.DISABLE === "true") {
          this.ufwActive = false;
          this.ufwLog.push("disable");
        }
        return result();
      }
      case "ufw.undo-package.apply":
        this.packages.delete("ufw");
        this.ufwRules = [];
        return result();

      // unattended-upgrades
      case "unattended-upgrades.check":
        return this.check(this.autoUpgradesOn() && this.upgradesServiceEnabled, {
          installed: this.installed("unattended-upgrades"),
          file: this.files.has(AUTO_UPGRADES_FILE) ? "present" : "absent",
          serviceEnabled: this.upgradesServiceEnabled,
        });
      case "unattended-upgrades.apply":
        if (!this.installed("unattended-upgrades")) {
          this.packages.set("unattended-upgrades", "2.9.1");
          this.upgradesServiceEnabled = false;
        }
        if (!this.autoUpgradesOn()) {
          this.files.set(AUTO_UPGRADES_FILE, 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n');
        }
        this.upgradesServiceEnabled = true;
        return result();
      case "unattended-upgrades.verify":
        return this.verify(this.autoUpgradesOn() && this.upgradesServiceEnabled, p);
      case "unattended-upgrades.undo.check":
      case "unattended-upgrades.undo.verify": {
        const ok =
          !this.files.has(AUTO_UPGRADES_FILE) &&
          !(p.REMOVE_PACKAGE === "true" && this.installed("unattended-upgrades")) &&
          !(p.DISABLE_SERVICE === "true" && this.upgradesServiceEnabled);
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "unattended-upgrades.undo.apply":
        this.files.delete(AUTO_UPGRADES_FILE);
        if (p.DISABLE_SERVICE === "true") this.upgradesServiceEnabled = false;
        if (p.REMOVE_PACKAGE === "true") this.packages.delete("unattended-upgrades");
        return result();

      // kernel settings
      case "tuning.check":
      case "tuning.apply":
      case "tuning.verify":
        return this.tuningScript(name, p);
      case "sysctl.check":
        return this.check(this.sysctlOk(p.SETTINGS ?? ""), {
          values: (p.SETTINGS ?? "")
            .split(" ")
            .map((setting) => {
              const key = setting.split("=")[0] ?? "";
              return `${key}=${this.sysctl.get(key) ?? ""}`;
            })
            .join(" "),
        });
      case "sysctl.apply": {
        const lines = (p.SETTINGS ?? "").split(" ").map((setting) => {
          const [key = "", want = ""] = setting.split("=");
          const value = Math.max(Number(want), this.sysctl.get(key) ?? 0);
          this.sysctl.set(key, value);
          return `${key} = ${value}`;
        });
        this.files.set(SYSCTL_FILE, `# Managed by OpsCrew.\n${lines.join("\n")}\n`);
        return result();
      }
      case "sysctl.verify":
        return this.verify(this.sysctlOk(p.SETTINGS ?? ""), p);
      case "sysctl.undo.check":
      case "sysctl.undo.verify": {
        const ok = !this.files.has(SYSCTL_FILE);
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "sysctl.undo.apply":
        this.files.delete(SYSCTL_FILE);
        for (const setting of (p.RESTORE ?? "").split(" ").filter(Boolean)) {
          const [key = "", value = ""] = setting.split("=");
          this.sysctl.set(key, Number(value));
        }
        return result();

      // IPv6 forwarding for Docker
      case "ipv6-forwarding.check":
        return this.check(this.files.has(p.FILE ?? ""));
      case "ipv6-forwarding.apply":
        this.files.set(p.FILE ?? "", "# Managed by OpsCrew.\n");
        return result();
      case "ipv6-forwarding.verify":
        return this.verify(this.files.has(p.FILE ?? ""), p);
      case "ipv6-forwarding.undo.check":
        return this.check(!this.files.has(p.FILE ?? ""));
      case "ipv6-forwarding.undo.apply":
        this.files.delete(p.FILE ?? "");
        return result();
      case "ipv6-forwarding.undo.verify":
        return this.verify(!this.files.has(p.FILE ?? ""), p);

      // docker daemon settings
      case "docker-daemon.check":
        return this.check(this.files.has(DOCKER_DAEMON_JSON_PATH) || this.dockerdFlags.length > 0 || this.swarm, {
          file: this.files.has(DOCKER_DAEMON_JSON_PATH) ? "present" : "absent",
        });
      case "docker-daemon.apply":
        if (this.files.has(DOCKER_DAEMON_JSON_PATH)) return result();
        this.files.set(DOCKER_DAEMON_JSON_PATH, Buffer.from(p.CONTENT_B64 ?? "", "base64").toString("utf8"));
        if (this.containers.length === 0) this.dockerRestarts += 1;
        else this.dockerReloads += 1;
        return result();
      case "docker-daemon.verify":
        return this.verify(this.files.has(DOCKER_DAEMON_JSON_PATH), p);
      case "docker-daemon.undo.check":
      case "docker-daemon.undo.verify": {
        const ok = this.files.get(DOCKER_DAEMON_JSON_PATH) !== DOCKER_DAEMON_JSON;
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "docker-daemon.undo.apply":
        if (this.files.get(DOCKER_DAEMON_JSON_PATH) === DOCKER_DAEMON_JSON) {
          this.files.delete(DOCKER_DAEMON_JSON_PATH);
          this.dockerReloads += 1;
        }
        return result();

      // fail2ban
      case "fail2ban.check":
        return this.check(this.fail2banOk(p), {
          installed: this.installed("fail2ban"),
          active: this.fail2banActive,
          jail: this.files.has(FAIL2BAN_JAIL_PATH) ? "present" : "absent",
        });
      case "fail2ban.apply":
        this.packages.set("fail2ban", "1.0.2");
        this.packages.set("python3-systemd", "235");
        this.files.set(FAIL2BAN_JAIL_PATH, Buffer.from(p.JAIL_B64 ?? "", "base64").toString("utf8"));
        this.fail2banActive = true;
        return result();
      case "fail2ban.verify":
        return this.verify(this.fail2banOk(p), p);
      case "fail2ban.undo.check":
      case "fail2ban.undo.verify": {
        const ok =
          !this.files.has(FAIL2BAN_JAIL_PATH) &&
          !(p.REMOVE_PACKAGE === "true" && this.installed("fail2ban")) &&
          !(p.DISABLE_SERVICE === "true" && this.fail2banActive);
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "fail2ban.undo.apply":
        this.files.delete(FAIL2BAN_JAIL_PATH);
        if (p.REMOVE_PACKAGE === "true") {
          this.packages.delete("fail2ban");
          this.fail2banActive = false;
        } else if (p.DISABLE_SERVICE === "true") {
          this.fail2banActive = false;
        }
        return result();

      // the shared folders and the app's own
      case "runtime-dirs.check":
        return this.check(
          FakeHost.words(p.DIRS).every((path) => this.dirOk(path)),
          Object.fromEntries(
            FakeHost.words(p.DIRS).map((path) => [path.slice("/srv/".length), this.dirs.has(path) ? "present" : "absent"]),
          ),
        );
      case "app-dirs.check":
        return this.check(FakeHost.words(p.DIRS).every((path) => this.dirOk(path)));
      case "runtime-dirs.apply":
      case "app-dirs.apply":
        for (const path of FakeHost.words(p.DIRS)) {
          const existing = this.dirs.get(path);
          this.dirs.set(path, { owner: "deploy", group: "deploy", mode: "750", entries: existing?.entries ?? 0 });
        }
        return result();
      case "runtime-dirs.verify":
      case "app-dirs.verify":
        return this.verify(FakeHost.words(p.DIRS).every((path) => this.dirOk(path)), p);
      case "app-dirs.teardown.check":
      case "app-dirs.teardown.verify": {
        const wipe = p.DELETE_DATA === "true";
        const app = p.APP_DIR ?? "";
        // Without DELETE_DATA the app's snapshots and game data stay in its folder.
        const kept = this.keptEntries(p);
        const paths = [...this.files.keys(), ...this.dirs.keys()];
        const appGone =
          kept.length > 0
            ? !paths.some((path) => FakeHost.goesBut(path, app, kept))
            : !this.dirs.has(app);
        const ok =
          !this.running(p.APP ?? "") &&
          appGone &&
          !this.files.has(p.SITE ?? "") &&
          !(wipe && (this.dirs.has(p.DATA_DIR ?? "") || this.volumes.has(p.APP ?? ""))) &&
          !(this.crontab ?? []).some((line) => new RegExp(p.CRON_RE ?? "").test(line));
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "app-dirs.teardown.apply": {
        if (this.crontab !== null) {
          const cron = new RegExp(p.CRON_RE ?? "");
          this.crontab = this.crontab.filter((line) => !cron.test(line));
        }
        this.removeProject(p.APP ?? "", p.DELETE_DATA === "true");
        this.files.delete(p.SITE ?? "");
        if (this.files.has(p.EDGE_COMPOSE ?? "")) {
          // kamal-proxy is started (when stopped) before the app's route goes.
          if (this.edgeUpFails) {
            return fail("The shared edge's kamal-proxy did not start, so OpsCrew could not remove the app's route from it.");
          }
          for (const container of this.containers) {
            if (container.project === EDGE_PROJECT && container.name.includes("kamal-proxy")) container.stopped = false;
          }
          this.proxyServices.delete(p.APP ?? "");
        }
        const kept = this.keptEntries(p);
        if (kept.length > 0) this.removeBut(p.APP_DIR ?? "", kept);
        else this.removeDir(p.APP_DIR ?? "");
        this.appFiles.delete(p.APP ?? "");
        if (p.DELETE_DATA === "true") this.removeDir(p.DATA_DIR ?? "");
        return result();
      }
      case "runtime-dirs.undo.check":
      case "runtime-dirs.undo.verify": {
        const ok = !FakeHost.words(p.DIRS).some((path) => this.dirs.has(path) && this.entries(path) === 0);
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "runtime-dirs.undo.apply":
        for (const path of FakeHost.words(p.DIRS)) {
          if (this.dirs.has(path) && this.entries(path) === 0) this.dirs.delete(path);
        }
        return result();

      // the app's record
      // A second app's record (no READY_FLAG parameter) leaves the first boot's flag alone.
      case "app-record.check":
        return this.check(
          this.files.get(p.RECORD_FILE ?? "") === p.RECORD && (p.READY_FLAG === undefined || this.files.has(READY_FLAG)),
          { record: this.files.has(p.RECORD_FILE ?? "") ? "present" : "absent" },
        );
      case "app-record.apply": {
        if (this.otherProject(p)) return fail(`Another project's OpsCrew app named ${p.APP} is already on this server.`);
        this.files.set(p.RECORD_FILE ?? "", p.RECORD ?? "");
        if (p.READY_FLAG !== undefined) this.files.set(READY_FLAG, "");
        return result();
      }
      case "app-record.verify":
        return this.verify(
          this.files.get(p.RECORD_FILE ?? "") === p.RECORD && (p.READY_FLAG === undefined || this.files.has(READY_FLAG)),
          p,
        );
      case "app-record.keep.check":
      case "app-record.keep.verify": {
        const ok = this.files.get(p.RECORD_FILE ?? "") === p.RECORD;
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "app-record.keep.apply":
        if (this.otherProject(p)) return fail(`Another project's OpsCrew app named ${p.APP} is already on this server.`);
        this.files.set(p.RECORD_FILE ?? "", p.RECORD ?? "");
        return result();
      case "app-record.teardown.check":
      case "app-record.teardown.verify": {
        const ok = !this.files.has(p.RECORD_FILE ?? "");
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "app-record.teardown.apply":
        if (this.otherProject(p)) return fail(`Another project's OpsCrew app named ${p.APP} is already on this server.`);
        this.files.delete(p.RECORD_FILE ?? "");
        return result();
      case "app-record.undo.check":
      case "app-record.undo.verify": {
        const ok = ![...this.files.keys()].some((path) => path.startsWith("/etc/opscrew/")) && !this.files.has(READY_FLAG);
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "app-record.undo.apply":
        if (this.appRecordLines().includes('"state":"active"')) {
          return fail("An OpsCrew app is still on this server; remove it first.");
        }
        this.files.delete(READY_FLAG);
        this.removeUnder("/etc/opscrew");
        return result();

      // the shared edge, with the last app
      case "edge.teardown.check":
      case "edge.teardown.verify": {
        const ok =
          !(p.REMOVE_DIR === "true" && this.dirs.has(EDGE_DIR)) &&
          !this.running(EDGE_PROJECT) &&
          !this.volumes.has(EDGE_PROJECT) &&
          !this.networks.has(EDGE_PROJECT);
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "edge.teardown.apply":
        this.removeProject(EDGE_PROJECT, true);
        this.networks.delete(EDGE_PROJECT);
        if (p.REMOVE_DIR === "true") this.removeDir(EDGE_DIR);
        return result();

      // tunnel connector
      case "tunnel-connector.check":
        // A new token (REWRITE): the check never skips the apply, as on a server.
        return this.check(this.tunnelOk(p) && p.REWRITE !== "true", {
          installed: this.files.has(`${p.DIR}/compose.yaml`),
        });
      case "tunnel-connector.apply": {
        const token = input.split("\n")[0] ?? "";
        if (token !== "") {
          if (/[^A-Za-z0-9+/=_.-]/.test(token)) return fail("The tunnel token has unexpected characters, so it was not written.");
          this.files.set(`${p.DIR}/tunnel.env`, `TUNNEL_TOKEN=${token}\n`);
          if (this.running(p.PROJECT ?? "")) this.tunnelRecreates += 1;
        } else if (p.NEEDS_TOKEN === "true" || !this.files.get(`${p.DIR}/tunnel.env`)) {
          return fail("No tunnel token arrived on standard input, so the tunnel connector was not set up.");
        }
        this.files.set(`${p.DIR}/tunnel.id`, `${p.TUNNEL_ID}\n`);
        this.files.set(`${p.DIR}/compose.yaml`, Buffer.from(p.COMPOSE_B64 ?? "", "base64").toString("utf8"));
        if (!this.running(p.PROJECT ?? "")) {
          this.containers.push({ name: `${p.PROJECT}-cloudflared-1`, project: p.PROJECT ?? "", ports: "" });
        }
        return result();
      }
      case "tunnel-connector.verify":
        return this.verify(this.tunnelOk(p), p);
      case "tunnel-connector.remove.check":
      case "portainer.remove.check":
        return this.check(this.removedOk(p));
      case "tunnel-connector.remove.apply":
      case "portainer.remove.apply":
        this.removeProject(p.PROJECT ?? "", p.DELETE_DATA === "true");
        this.removeUnder(p.DIR ?? "");
        return result();
      case "tunnel-connector.remove.verify":
      case "portainer.remove.verify":
        return this.verify(this.removedOk(p), p);

      // portainer
      case "portainer.check":
        return this.check(this.portainerOk(p), { installed: this.files.has(`${p.DIR}/compose.yaml`) });
      case "portainer.apply": {
        const password = input.split("\n")[0] ?? "";
        const dir = p.DIR ?? "";
        if (password !== "") {
          this.files.set(`${dir}/admin_password`, password);
          this.files.set(`${dir}/compose.yaml`, Buffer.from(p.INITIAL_B64 ?? "", "base64").toString("utf8"));
          this.portainerAdmin = true;
        } else if (p.NEEDS_PASSWORD === "true") {
          return fail("No Portainer admin password arrived on standard input, so Portainer was not set up.");
        } else {
          this.files.set(`${dir}/compose.yaml`, Buffer.from(p.FINAL_B64 ?? "", "base64").toString("utf8"));
        }
        if (!this.running(p.PROJECT ?? "")) {
          this.containers.push({ name: `${p.PROJECT}-portainer-1`, project: p.PROJECT ?? "", ports: "127.0.0.1:9443->9443/tcp" });
        }
        this.volumes.set(p.PROJECT ?? "", 1);
        if (!this.portainerAdmin) {
          this.removeProject(p.PROJECT ?? "", false);
          this.files.delete(`${dir}/admin_password`);
          return fail(
            password === ""
              ? "Portainer has data on this server but no admin account, and no admin password reached the server, so OpsCrew stopped it. Run opscrew portainer disable --delete-data and turn Portainer on again."
              : "Portainer started without an admin account, so OpsCrew stopped it.",
          );
        }
        this.files.set(`${dir}/compose.yaml`, Buffer.from(p.FINAL_B64 ?? "", "base64").toString("utf8"));
        this.files.delete(`${dir}/admin_password`);
        return result();
      }
      case "portainer.verify":
        return this.verify(this.portainerOk(p), p);

      // the GitHub Actions runner's root parts on a server the user owns
      case "platform-runner.root.apply":
      case "github-runner.root.apply": {
        this.runnerPrepared = true;
        const dir = this.dirs.get(RUNNERS_DIR);
        this.dirs.set(RUNNERS_DIR, { owner: "deploy", group: "deploy", mode: "750", entries: dir?.entries ?? 0 });
        return result();
      }
      case "platform-runner.remove.root.apply":
      case "github-runner.remove.root.apply":
        // deploy's lingering goes with the last runner; the folder only when OpsCrew made it.
        if (this.runners.size === 0) {
          this.runnerPrepared = false;
          if (p.REMOVE_PARENT === "true" && (this.dirs.get(RUNNERS_DIR)?.entries ?? 0) === 0) this.dirs.delete(RUNNERS_DIR);
        }
        return result();

      case "package-repair.check":
        return this.check(!this.dpkgInterrupted, { interrupted: true });
      case "package-repair.apply":
        this.dpkgInterrupted = false;
        return result();
      case "package-repair.verify":
        return this.verify(!this.dpkgInterrupted, p);

      case "docker.keep.check":
        return this.check(true);

      // the monitoring add-ons
      case "beszel.check":
      case "alloy.check":
        // A new secret (REWRITE): the check never skips the apply, as on a server.
        return this.check(this.addonOk(p) && p.REWRITE !== "true", {
          installed: this.files.has(`${p.DIR}/compose.yaml`),
        });
      case "beszel.apply":
      case "alloy.apply":
        return this.addonApply(name, p, input);
      case "beszel.verify":
      case "alloy.verify":
        return this.verify(this.addonOk(p), p);
      case "beszel.remove.check":
      case "alloy.remove.check": {
        const checked = this.check(this.addonRemovedOk(p));
        return p.KEEP_DATA === "true" && this.hasHistory(p.DIR ?? "")
          ? result(`addon.history=kept\n${checked.stdout}`)
          : checked;
      }
      case "beszel.remove.apply":
      case "alloy.remove.apply": {
        const dir = p.DIR ?? "";
        const history = p.KEEP_DATA === "true" && this.hasHistory(dir);
        const kept = (path: string) => history && (path === dir || path === `${dir}/data` || path.startsWith(`${dir}/data/`));
        this.removeProject(p.PROJECT ?? "", true);
        for (const path of [...this.files.keys()]) if (path.startsWith(`${dir}/`) && !kept(path)) this.files.delete(path);
        for (const path of [...this.madeDirs]) if ((path === dir || path.startsWith(`${dir}/`)) && !kept(path)) this.madeDirs.delete(path);
        if (p.MASK) this.files.delete(p.MASK);
        return result();
      }
      case "beszel.remove.verify":
      case "alloy.remove.verify":
        return this.verify(this.addonRemovedOk(p), p);

      // the monitoring stack, always as root
      case "monitoring.check":
        return this.check(this.stackOk(p) && p.REWRITE !== "true", {
          installed: this.files.has(`${p.DIR}/compose.yaml`),
        });
      case "monitoring.apply":
        return this.stackApply(p, input);
      case "monitoring.verify":
        return this.verify(this.stackOk(p), p);
      case "monitoring.remove.check": {
        // Volumes that stay are still the owner's (see monitoringRemoveScripts).
        const checked = this.check(this.stackRemovedOk(p));
        return p.REMOVE_DATA !== "true" && this.volumes.has(p.PROJECT ?? "")
          ? result(`addon.history=kept\n${checked.stdout}`)
          : checked;
      }
      case "monitoring.remove.apply": {
        const dir = p.DIR ?? "";
        this.removeProject(p.PROJECT ?? "", p.REMOVE_DATA === "true");
        for (const path of [...this.files.keys()]) if (path.startsWith(`${dir}/`)) this.files.delete(path);
        for (const path of [...this.madeDirs]) if (path === dir || path.startsWith(`${dir}/`)) this.madeDirs.delete(path);
        return result();
      }
      case "monitoring.remove.verify":
        return this.verify(this.stackRemovedOk(p), p);

      // the previews step's root part on a server the user owns
      case "previews.cron.apply":
        if (!root) throw new Error("fake host: previews.cron.apply must run as root");
        this.cron = true;
        return result();
      // and the drills step's
      case "drills.cron.apply":
        if (!root) throw new Error("fake host: drills.cron.apply must run as root");
        this.cron = true;
        return result();
    }
    throw new Error(`fake host: unknown script ${name}`);
  }

  /** The recipe folder's files the step manages: not the values, the log or dot-files. */
  private recipeFiles(dir: string): string[] {
    return [...this.files.keys()]
      .filter((path) => path.startsWith(`${dir}/`))
      .map((path) => path.slice(dir.length + 1))
      .filter((name) => name !== "values.env" && name !== "previews.log")
      .filter((name) => !name.split("/").some((part) => part.startsWith(".")))
      .sort();
  }

  /** The `snapshot-schedules` section: the apps with a line of scheduled snapshots in deploy's crontab. */
  private snapshotScheduleLines(): string {
    const tag = / # opscrew-snapshots ([a-z0-9][a-z0-9-]*)$/;
    return (this.crontab ?? []).flatMap((line) => tag.exec(line)?.[1] ?? []).join("\n");
  }

  /** The entries of `KEPT` in the app's folder an `app-dirs.teardown` keeps (none with DELETE_DATA). */
  private keptEntries(p: Record<string, string>): string[] {
    if (p.DELETE_DATA === "true") return [];
    return FakeHost.words(p.KEPT)
      .map((name) => `${p.APP_DIR}/${name}`)
      .filter((path) => this.dirs.has(path) || this.files.has(path));
  }

  /**
   * The `game-data` section: `<app> <name>` for each of the game agent's data folders and log in
   * an app's folder, by app, each app's in `GAME_DATA_ENTRIES` order.
   */
  private gameDataLines(): string {
    const folder = new RegExp(`^${APPS_DIR}/([a-z0-9-]+)$`);
    const apps = [...this.dirs.keys()].flatMap((path) => folder.exec(path)?.[1] ?? []).sort();
    return apps
      .flatMap((app) =>
        GAME_DATA_ENTRIES.filter((name) => {
          const path = `${APPS_DIR}/${app}/${name}`;
          return this.dirs.has(path) || this.files.has(path);
        }).map((name) => `${app} ${name}`),
      )
      .join("\n");
  }

  /** The `snapshot-dirs` section: the apps whose folder holds a `.snapshots` folder. */
  private snapshotDirLines(): string {
    const dir = new RegExp(`^${APPS_DIR}/([a-z0-9-]+)/\\.snapshots$`);
    return [...this.dirs.keys()].flatMap((path) => dir.exec(path)?.[1] ?? []).sort().join("\n");
  }

  /**
   * The previews section as `PREVIEWS_SNIPPET` prints it: each app folder with the preview
   * command, its files' SHA-256, its values file, its cron lines and its previews' folders.
   */
  private previewLines(): string {
    const command = new RegExp(`^${APPS_DIR}/([a-z0-9-]+)/${PREVIEW_COMMAND_FILE}$`);
    const apps = [...this.files.keys()]
      .map((path) => command.exec(path)?.[1])
      .filter((app): app is string => app !== undefined)
      .sort();
    return apps
      .flatMap((app) => {
        const dir = `${APPS_DIR}/${app}`;
        const preview = new RegExp(`^${dir}-pr-([1-9][0-9]{0,5})$`);
        return [
          `recipe ${app}`,
          ...this.recipeFiles(dir).map((name) => `file ${app} ${name} ${sha256(this.files.get(`${dir}/${name}`) ?? "")}`),
          ...(this.files.has(`${dir}/values.env`) ? [`values ${app}`] : []),
          ...(this.files.has(`/srv/edge/tls/${app}/origin.pem`) && this.files.has(`/srv/edge/tls/${app}/origin.key`) ? [`tls ${app}`] : []),
          ...(this.crontab ?? []).filter((line) => line.endsWith(` ${dir}/${PREVIEW_COMMAND_FILE} gc`)).map((line) => `cron ${app} ${line}`),
          ...[...this.dirs.keys()].flatMap((path) => {
            const n = preview.exec(path)?.[1];
            return n === undefined ? [] : [`preview ${app} ${n}`];
          }),
        ];
      })
      .join("\n");
  }

  /**
   * The previews step's scripts, as the deploy user: the recipe's files from stdin after the
   * values (base64, with exactly the planned names), the key line and the cron line; removed,
   * the key line, the cron line, each listed preview through its command, then the folder.
   */
  private previewsScript(name: string, p: Record<string, string>, input: string): CommandResult {
    const deploy = this.users.get("deploy");
    if (deploy === undefined) return fail("The deploy user has no home directory.");
    const dir = p.DIR ?? "";
    const comment = new RegExp((p.KEY_RE ?? "").replace("[[:space:]]", "\\s"));
    const cron = new RegExp((p.CRON_RE ?? "").replace("[[:space:]]", "\\s"));
    const tab = this.crontab ?? [];
    const numbers = FakeHost.words(p.NUMBERS);
    if (name.startsWith("previews.remove")) {
      const preview = new RegExp(`^${dir}-pr-([1-9][0-9]{0,5})$`);
      const unlisted = [...this.dirs.keys()].flatMap((path) => {
        const n = preview.exec(path)?.[1];
        return n === undefined || numbers.includes(n) ? [] : [`pr-${n}`];
      });
      const ok =
        !deploy.keys.some((key) => comment.test(key)) &&
        !tab.some((line) => cron.test(line)) &&
        !this.dirs.has(dir) &&
        this.recipeFiles(dir).length === 0 &&
        !this.files.has(`${dir}/values.env`) &&
        !this.files.has(`${p.TLS_DIR}/origin.pem`) &&
        !this.files.has(`${p.TLS_DIR}/origin.key`) &&
        numbers.every((n) => !this.dirs.has(`${dir}-pr-${n}`)) &&
        unlisted.length === 0;
      if (name.endsWith(".check")) return this.check(ok);
      if (name.endsWith(".verify")) return this.verify(ok, p);
      deploy.keys = deploy.keys.filter((key) => !comment.test(key));
      if (this.crontab !== null) this.crontab = tab.filter((line) => !cron.test(line));
      if (unlisted.length > 0) {
        return fail(`A preview started after this plan was made (${unlisted.join(" ")}), so OpsCrew removed only the preview key and the cleanup. Make the plan again.`);
      }
      for (const n of numbers) {
        if (this.files.has(`${dir}/${p.COMMAND_FILE}`)) {
          this.previewDowns.push(`${dir.slice(APPS_DIR.length + 1)} ${n}`);
          this.removeDir(`${dir}-pr-${n}`);
        } else if (this.dirs.has(`${dir}-pr-${n}`)) {
          return fail(`The preview pr-${n} is still on the server, and the command that removes it (${dir}/${p.COMMAND_FILE}) is gone.`);
        }
      }
      this.removeDir(dir);
      this.files.delete(`${p.TLS_DIR}/origin.pem`);
      this.files.delete(`${p.TLS_DIR}/origin.key`);
      return result();
    }
    const manifest = FakeHost.words(p.MANIFEST).map((entry) => [entry.slice(0, entry.indexOf(":")), entry.slice(entry.indexOf(":") + 1)]);
    const ok =
      manifest.every(([path, sum]) => sha256(this.files.get(`${dir}/${path}`) ?? "") === sum) &&
      this.recipeFiles(dir).join(" ") === [...FakeHost.words(p.PATHS)].sort().join(" ") &&
      this.files.has(`${dir}/values.env`) &&
      this.fileModes.get(`${dir}/values.env`) === "600" &&
      this.files.has(`${p.TLS_DIR}/origin.pem`) &&
      this.fileModes.get(`${p.TLS_DIR}/origin.key`) === "600" &&
      deploy.keys.filter((key) => comment.test(key)).length === 1 &&
      deploy.keys.includes(p.LINE ?? "") &&
      tab.filter((line) => cron.test(line)).length === 1 &&
      tab.includes(p.CRON_LINE ?? "");
    if (name.endsWith(".check")) return p.REWRITE === "true" ? this.check(false) : this.check(ok);
    if (name.endsWith(".verify")) return this.verify(ok, p);
    if (!this.cron) return fail("This server has no crontab command, so OpsCrew cannot add the hourly cleanup of idle previews.");
    const [valuesB64 = "", certB64 = "", keyB64 = "", ...lines] = input.split("\n");
    const certificate = Buffer.from(certB64, "base64").toString("utf8");
    const key = Buffer.from(keyB64, "base64").toString("utf8");
    if (!certificate.startsWith("-----BEGIN CERTIFICATE-----")) {
      return fail("The previews' certificate did not arrive on standard input, so OpsCrew changed nothing.");
    }
    const values = Buffer.from(valuesB64, "base64").toString("utf8").replace(/\n$/, "");
    const names = values === "" ? [] : values.split("\n").map((line) => line.slice(0, line.indexOf("=")));
    if (names.join(" ") !== (p.VALUE_NAMES ?? "")) {
      return fail("The preview values supplied are not the ones this plan lists, so OpsCrew changed nothing.");
    }
    const paths = FakeHost.words(p.PATHS);
    for (const [index, path] of paths.entries()) {
      const b64 = lines[index] ?? "";
      if (b64 === "") return fail(`The recipe's file ${path} did not arrive on standard input, so OpsCrew stopped.`);
      this.files.set(`${dir}/${path}`, Buffer.from(b64, "base64").toString("utf8"));
    }
    for (const stale of this.recipeFiles(dir)) if (!paths.includes(stale)) this.files.delete(`${dir}/${stale}`);
    this.files.set(`${dir}/values.env`, values === "" ? "" : `${values}\n`);
    this.fileModes.set(`${dir}/values.env`, "600");
    this.files.set(`${p.TLS_DIR}/origin.pem`, certificate);
    this.fileModes.set(`${p.TLS_DIR}/origin.pem`, "644");
    this.files.set(`${p.TLS_DIR}/origin.key`, key);
    this.fileModes.set(`${p.TLS_DIR}/origin.key`, "600");
    deploy.keys =[...deploy.keys.filter((key) => !comment.test(key)), p.LINE ?? ""];
    this.crontab = [...tab.filter((line) => !cron.test(line)), p.CRON_LINE ?? ""];
    return result();
  }

  /** True when a file or folder the fake keeps is `path` or under it. */
  private holds(path: string): boolean {
    return [...this.files.keys(), ...this.dirs.keys()].some((each) => each === path || each.startsWith(`${path}/`));
  }

  /** Removes `path`, a file or a folder, with everything under it. */
  private removeAll(path: string): void {
    this.files.delete(path);
    this.removeDir(path);
  }

  /**
   * The drills section as `DRILLS_SNIPPET` prints it: the deploy user's lines with an app's drill
   * tag, then each app folder's recipe (its files' SHA-256, its values' mode and SHA-256) and
   * whether a drill's copy is there.
   */
  private drillLines(): string {
    const tag = / # opscrew-drill ([a-z0-9][a-z0-9-]*)$/;
    const cron = (this.crontab ?? []).flatMap((line) => {
      const app = tag.exec(line)?.[1];
      return app === undefined ? [] : [`cron ${app} ${line}`];
    });
    const folder = new RegExp(`^${APPS_DIR}/([a-z0-9-]+)$`);
    const apps = [...new Set([...this.dirs.keys()].flatMap((path) => folder.exec(path)?.[1] ?? []))].sort();
    return [
      ...cron,
      ...apps.flatMap((app) => {
        const dir = `${APPS_DIR}/${app}`;
        const recipe = `${dir}/.drill-recipe`;
        const values = this.files.get(`${recipe}/values.env`);
        return [
          ...(this.holds(recipe)
            ? [
                `recipe ${app}`,
                ...this.recipeFiles(recipe).map((name) => `file ${app} ${name} ${sha256(this.files.get(`${recipe}/${name}`) ?? "")}`),
                ...(values === undefined ? [] : [`values ${app} ${this.fileModes.get(`${recipe}/values.env`) ?? "644"} ${sha256(values)}`]),
              ]
            : []),
          ...(this.holds(`${dir}/.drill`) || this.holds(`/srv/data/${app}-drill`) ? [`left ${app}`] : []),
        ];
      }),
    ].join("\n");
  }

  /**
   * The drills step's scripts, as the deploy user: the values (one line of base64, checked by
   * their SHA-256), then the recipe's files from stdin, and the app's hourly line.
   */
  private drillsScript(name: string, p: Record<string, string>, input: string): CommandResult {
    const recipe = p.RECIPE ?? "";
    const values = `${recipe}/values.env`;
    const cron = new RegExp(p.CRON_RE ?? "");
    const tab = this.crontab ?? [];
    const manifest = FakeHost.words(p.MANIFEST).map((entry) => [entry.slice(0, entry.indexOf(":")), entry.slice(entry.indexOf(":") + 1)]);
    const ok =
      manifest.every(([path, sum]) => sha256(this.files.get(`${recipe}/${path}`) ?? "") === sum) &&
      this.recipeFiles(recipe).join(" ") === [...FakeHost.words(p.PATHS)].sort().join(" ") &&
      this.files.has(values) &&
      this.fileModes.get(values) === "600" &&
      sha256(this.files.get(values) ?? "") === p.VALUES_SHA256 &&
      tab.filter((line) => cron.test(line)).length === 1 &&
      tab.includes(p.CRON_LINE ?? "");
    if (name.endsWith(".check")) return this.check(ok);
    if (name.endsWith(".verify")) return this.verify(ok, p);
    if (!this.cron) return fail("This server has no crontab command, so OpsCrew cannot schedule the restore drills.");
    // As the login, the app's folder is made when the first deploy has not made it yet.
    if (p.RUN_AS === "login" && !this.holds(p.DIR ?? "")) this.dirs.set(p.DIR ?? "", { owner: "deploy", group: "deploy", mode: "755", entries: 0 });
    if (!this.dirs.has(p.DIR ?? "")) return fail(`${p.DIR} is not the app's folder, so OpsCrew did not set up its restore drills.`);
    const [valuesB64 = "", ...lines] = input.split("\n");
    const text = Buffer.from(valuesB64, "base64").toString("utf8");
    if (sha256(text) !== p.VALUES_SHA256) {
      return fail("The drill's values supplied (.env.preview's) are not the ones this plan names, so OpsCrew changed nothing.");
    }
    const paths = FakeHost.words(p.PATHS);
    for (const [index, path] of paths.entries()) {
      const b64 = lines[index] ?? "";
      if (b64 === "") return fail(`The drill's file ${path} did not arrive on standard input, so OpsCrew stopped.`);
      this.files.set(`${recipe}/${path}`, Buffer.from(b64, "base64").toString("utf8"));
      this.fileModes.set(`${recipe}/${path}`, path.endsWith(".env") ? "600" : "644");
    }
    for (const stale of this.recipeFiles(recipe)) if (!paths.includes(stale)) this.files.delete(`${recipe}/${stale}`);
    this.files.set(values, text);
    this.fileModes.set(values, "600");
    this.crontab = [...tab.filter((line) => !cron.test(line)), p.CRON_LINE ?? ""];
    return result();
  }

  /**
   * The drills' removal, as root: the app's line, then the drill's project with its volumes, the
   * recipe, `.drill/` and the copy's data folder.
   */
  private drillsRemoveScript(name: string, p: Record<string, string>): CommandResult {
    const cron = new RegExp(p.CRON_RE ?? "");
    const project = p.PROJECT ?? "";
    const ok =
      !(this.crontab ?? []).some((line) => cron.test(line)) &&
      ![p.RECIPE, p.DRILLS, p.DATA].some((path) => this.holds(path ?? "")) &&
      !this.containers.some((container) => container.project === project) &&
      !this.volumes.has(project);
    if (name.endsWith(".check")) return this.check(ok);
    if (name.endsWith(".verify")) return this.verify(ok, p);
    if (this.crontab !== null) this.crontab = this.crontab.filter((line) => !cron.test(line));
    this.removeProject(project, true);
    for (const path of [p.RECIPE, p.DRILLS, p.DATA]) this.removeAll(path ?? "");
    return result();
  }

  /** The stack's files match the plan's and its password file is root's 0640 (`files_ok`). */
  private stackFilesOk(p: Record<string, string>): boolean {
    const dir = p.DIR ?? "";
    if (this.files.get(`${dir}/.opscrew-files`)?.trimEnd() !== p.MANIFEST) return false;
    for (const entry of FakeHost.words(p.MANIFEST)) {
      const at = entry.indexOf(":");
      if (sha256(this.files.get(`${dir}/${entry.slice(0, at)}`) ?? "") !== entry.slice(at + 1)) return false;
    }
    const credential = `${dir}/${p.CREDENTIAL}`;
    return Boolean(this.files.get(credential)) && this.fileModes.get(credential) === "0:0:640";
  }

  /** The stack's files are as planned, and it runs. */
  private stackOk(p: Record<string, string>): boolean {
    return this.stackFilesOk(p) && this.running(p.PROJECT ?? "");
  }

  /** The stack's apply: the password, then its files from stdin in the order of PATHS, then up. */
  private stackApply(p: Record<string, string>, input: string): CommandResult {
    const [pw = "", ...lines] = input.split("\n");
    if (!/^[A-Za-z0-9_-]+$/.test(pw)) {
      return fail("No valid Grafana admin password arrived on standard input, so the monitoring stack was not set up.");
    }
    if (!this.users.has("deploy")) return fail("The deploy user is missing, so OpsCrew cannot set up the monitoring stack.");
    const dir = p.DIR ?? "";
    this.madeDirs.add(dir);
    for (const sub of FakeHost.words(p.DIRS)) this.madeDirs.add(`${dir}/${sub}`);
    const credential = `${dir}/${p.CREDENTIAL}`;
    this.files.set(credential, pw);
    this.fileModes.set(credential, "0:0:640");
    for (const [index, path] of FakeHost.words(p.PATHS).entries()) {
      const b64 = lines[index] ?? "";
      if (b64 === "") return fail(`The monitoring stack's file ${path} did not arrive on standard input, so OpsCrew stopped.`);
      this.files.set(`${dir}/${path}`, Buffer.from(b64, "base64").toString("utf8"));
    }
    const project = p.PROJECT ?? "";
    this.addonUps.set(project, (this.addonUps.get(project) ?? 0) + 1);
    if (!this.running(project)) {
      for (const service of ["front", "grafana", "loki", "prometheus"]) {
        this.containers.push({ name: `${project}-${service}-1`, project, ports: "" });
      }
    }
    this.volumes.set(project, 3);
    this.files.set(`${dir}/.opscrew-files`, `${p.MANIFEST}\n`);
    return result();
  }

  /** The stack is gone: its folder and containers, and its volumes when its data goes. */
  private stackRemovedOk(p: Record<string, string>): boolean {
    const dir = p.DIR ?? "";
    const project = p.PROJECT ?? "";
    return (
      ![...this.files.keys(), ...this.madeDirs].some((path) => path === dir || path.startsWith(`${dir}/`)) &&
      !this.running(project) &&
      !(p.REMOVE_DATA === "true" && this.volumes.has(project))
    );
  }

  /** The `network-filter` step's end state holds (see its `verify_state`). */
  private networkFilterOk(p: Record<string, string>): boolean {
    const filter = this.networkFilters.get(p.IFACE ?? "");
    const is = (path: string | undefined, sum: string | undefined) => {
      const content = this.files.get(path ?? "");
      return content !== undefined && sha256(content) === sum;
    };
    const chain = `OPSCREW-${p.IFACE}`;
    const planned = filterRules(this.files.get(p.SCRIPT ?? "") ?? "").map((spec) => `-A ${chain} ${spec}`);
    return (
      filter !== undefined &&
      is(p.SCRIPT, p.SCRIPT_SHA256) &&
      is(p.UNIT_FILE, p.UNIT_SHA256) &&
      is(p.DROP_IN, p.DROPIN_SHA256) &&
      filter.enabled &&
      filter.active &&
      filter.jump &&
      filter.rules.join("\n") === planned.join("\n")
    );
  }

  /** Another interface's filter script than the step's is on the fake. */
  private otherFilters(p: Record<string, string>): boolean {
    return [...this.files.keys()].some((path) => path.startsWith(`${p.SCRIPT_PREFIX}wg-opscrew`) && path !== p.SCRIPT);
  }

  /** The `network-filter` step's removal holds (see its `verify_state`). */
  private networkFilterRemovedOk(p: Record<string, string>): boolean {
    return (
      !this.files.has(p.SCRIPT ?? "") &&
      !this.files.has(p.DROP_IN ?? "") &&
      !this.networkFilters.has(p.IFACE ?? "") &&
      (this.otherFilters(p) || !this.files.has(p.UNIT_FILE ?? ""))
    );
  }

  /** OpsCrew's public rules for the SSH port (and cloud-init's on a cloud server) that are not wanted. */
  private publicSshExtra(p: Record<string, string>): UfwRule[] {
    const want = (p.WANT ?? "").split(";").filter(Boolean);
    const own = new RegExp(`^allow (${p.PORT}/tcp|from [0-9a-f.:/]+ to any port ${p.PORT} proto tcp)$`);
    return this.ufwRules.filter(
      (rule) =>
        ((rule.comment === p.SSH_COMMENT && own.test(rule.rule)) ||
          (p.CLOUD === "true" && rule.comment === null && rule.rule === `allow ${p.PORT}/tcp`)) &&
        !want.includes(rule.rule.slice("allow ".length)),
    );
  }

  /** OpsCrew's rules for admin pages on the interface. */
  private adminPortRules(p: Record<string, string>): UfwRule[] {
    return this.ufwRules.filter((rule) => rule.comment === p.COMMENT && rule.rule.startsWith(`allow in on ${p.IFACE} from `));
  }

  /** The `admin-ports` step's end state holds (see its `verify_state`). */
  private adminPortsOk(p: Record<string, string>): boolean {
    const want = (p.WANT ?? "").split(";").filter(Boolean).map((rule) => `allow ${rule}`);
    const own = this.adminPortRules(p).map(({ rule }) => rule);
    return own.every((rule) => want.includes(rule)) && (p.CLOSING === "true" || want.every((rule) => own.includes(rule)));
  }

  /** The `public-ssh` step's end state holds (see its `verify_state`). */
  private publicSshOk(p: Record<string, string>): boolean {
    const want = (p.WANT ?? "").split(";").filter(Boolean);
    return (
      this.installed("ufw") &&
      this.publicSshExtra(p).length === 0 &&
      (p.OPEN === "true"
        ? want.every((rule) => this.hasRule(rule))
        : this.ufwActive && this.hasRule(p.NETWORK_RULE ?? "")) &&
      !this.timers.has("ufw")
    );
  }

  /** The `grant` step's scripts, run as deploy: the device's login in the fake's databases. */
  private grantScript(name: string, p: Record<string, string>, input: string): CommandResult {
    const key = `${p.PROJECT}/${p.SERVICE}/${p.LOGIN}`;
    const state = this.databaseLogins.get(key);
    const ok = p.REMOVE === "true" ? state === undefined : state === p.WANT;
    if (name === "grant.check") return this.check(ok && p.REWRITE !== "true");
    if (name === "grant.verify") return this.verify(ok, p);
    if (p.REMOVE === "true") {
      if (state !== undefined) this.grantLog.push(`drop ${key}`);
      this.databaseLogins.delete(key);
      return result();
    }
    if (!/^[A-Za-z0-9]+$/.test(input.split("\n")[0] ?? "")) {
      return fail("The login's password did not arrive on standard input, so OpsCrew changed nothing.");
    }
    this.grantLog.push(`${state === undefined ? "create" : "update"} ${key}`);
    this.databaseLogins.set(key, p.WANT ?? "");
    return result();
  }

  /** The `network` step's end state holds (see its `verify_state`). */
  private networkOk(p: Record<string, string>): boolean {
    const wg = this.wireguard.get(p.IFACE ?? "");
    const is = (path: string | undefined, sum: string | undefined) => {
      const content = this.files.get(path ?? "");
      return content !== undefined && sha256(content) === sum;
    };
    return (
      this.installed("wireguard-tools") &&
      is(p.CONFIG, p.CONFIG_SHA256) &&
      wgPublicKey(this.files.get(p.KEY_FILE ?? "") ?? "") === p.PUBLIC_KEY &&
      wg?.enabled === true &&
      is(p.DROP_IN, p.DROPIN_SHA256) &&
      this.hasRule(`${p.PORT}/udp`) &&
      this.hasRule(`in on ${p.IFACE} to any port ${p.SSH_PORT} proto tcp`) &&
      this.localRules(p).every((rule) => this.hasRule(rule)) &&
      this.staleOwnLocal(p).length === 0 &&
      wg.active &&
      wg.address === p.ADDRESS &&
      wg.peers.map((key) => `${key} `).sort().join("") === p.PEER_KEYS
    );
  }

  private networkApply(p: Record<string, string>, input: string): CommandResult {
    if (!this.installed("ufw")) return fail("ufw is not installed, so OpsCrew cannot open the private network's port.");
    const iface = p.IFACE ?? "";
    if (!this.installed("wireguard-tools")) {
      this.packages.set("wireguard-tools", "1.0.20210914-1ubuntu4");
      this.wireguardLog.push("install wireguard-tools");
    }
    const key = input.split("\n")[0] ?? "";
    if (key !== "") {
      if (/[^A-Za-z0-9+/=]/.test(key)) return fail("The WireGuard key has unexpected characters, so it was not written.");
      if (wgPublicKey(key) !== p.PUBLIC_KEY) {
        return fail("The WireGuard key that arrived on standard input is not the one the plan names, so it was not written.");
      }
      this.files.set(p.KEY_FILE ?? "", `${key}\n`);
      this.wireguardLog.push(`key ${iface}`);
    }
    const stored = this.files.get(p.KEY_FILE ?? "");
    if (stored === undefined) return fail(`No WireGuard key arrived on standard input, and the server has none for ${iface} yet.`);
    if (wgPublicKey(stored) !== p.PUBLIC_KEY) {
      return fail(`The server's WireGuard key for ${iface} is not the one the plan names, and no key arrived on standard input.`);
    }
    const decode = (value: string | undefined) => Buffer.from(value ?? "", "base64").toString("utf8");
    this.files.set(p.CONFIG ?? "", decode(p.CONFIG_B64));
    this.files.set(p.DROP_IN ?? "", decode(p.DROPIN_B64));
    const wg = this.wireguard.get(iface) ?? { enabled: false, active: false, address: "", peers: [] };
    this.wireguardLog.push(!wg.active ? `start ${iface}` : wg.address !== p.ADDRESS ? `restart ${iface}` : `syncconf ${iface}`);
    this.wireguard.set(iface, {
      enabled: true,
      active: true,
      address: p.ADDRESS ?? "",
      peers: (p.PEER_KEYS ?? "").split(" ").filter(Boolean),
    });
    const sshRule = `in on ${iface} to any port ${p.SSH_PORT} proto tcp`;
    if (!this.hasRule(`${p.PORT}/udp`)) this.ufwRules.push({ rule: `allow ${p.PORT}/udp`, comment: p.UDP_COMMENT ?? null });
    if (!this.hasRule(sshRule)) this.ufwRules.push({ rule: `allow ${sshRule}`, comment: p.SSH_COMMENT ?? null });
    for (const rule of this.localRules(p)) {
      if (!this.hasRule(rule)) this.ufwRules.push({ rule: `allow ${rule}`, comment: p.LOCAL_COMMENT ?? null });
    }
    const stale = this.staleOwnLocal(p);
    this.ufwRules = this.ufwRules.filter((r) => !stale.includes(r));
    return result();
  }

  /** The Docker networks' rules the `network` step plans, per pool and local port. */
  private localRules(p: Record<string, string>): string[] {
    const ports = (p.LOCAL_PORTS ?? "").split(" ").filter(Boolean);
    return (p.POOLS ?? "")
      .split(" ")
      .flatMap((pool) => ports.map((port) => `from ${pool} to ${p.HOST_IP} port ${port} proto tcp`));
  }

  /** OpsCrew's Docker networks' rules to this step's address on a port it no longer names. */
  private staleOwnLocal(p: Record<string, string>): UfwRule[] {
    const ports = (p.LOCAL_PORTS ?? "").split(" ");
    return this.ufwRules.filter((r) => {
      const match = /^allow from \S+ to (\S+) port (\d+) proto tcp$/.exec(r.rule);
      return (
        r.comment === p.LOCAL_COMMENT &&
        match !== null &&
        match[1] === p.HOST_IP &&
        !ports.includes(match[2] ?? "")
      );
    });
  }

  /** OpsCrew's Docker networks' rules to an address no interface that stays has (`OTHERS`). */
  private staleLocalRules(p: Record<string, string>): UfwRule[] {
    const kept = (p.OTHERS ?? "")
      .split(" ")
      .filter(Boolean)
      .map((other) => /^Address = ([0-9.]+)\//m.exec(this.files.get(`${p.WG_DIR}/${other}.conf`) ?? "")?.[1]);
    return this.ufwRules.filter((r) => {
      const address = /^allow from \S+ to (\S+) port \d+ proto tcp$/.exec(r.rule)?.[1];
      return r.comment === p.LOCAL_COMMENT && address !== undefined && !kept.includes(address);
    });
  }

  /** The private networks' section as the inspection prints it as root (`NETWORK_SNIPPET`). */
  private networkStateText(): string {
    const dropIn = this.files.get(NETWORK_DROP_IN);
    const configs = [...this.files.keys()]
      .map((path) => /^\/etc\/wireguard\/(wg-opscrew\d+)\.conf$/.exec(path)?.[1])
      .filter((name): name is string => name !== undefined)
      .sort();
    const unit = this.files.get(NETWORK_FILTER_UNIT);
    const scripts = [...this.files.keys()]
      .filter((path) => path.startsWith(`${NETWORK_FILTER_SCRIPT_PREFIX}wg-opscrew`))
      .map((path) => path.slice(NETWORK_FILTER_SCRIPT_PREFIX.length))
      .sort();
    return [
      `dropin ${dropIn === undefined ? "-" : sha256(dropIn)}`,
      ...configs.flatMap((name) => {
        const wg = this.wireguard.get(name);
        const key = wgPublicKey(this.files.get(`/etc/wireguard/${name}.key`) ?? "");
        return [
          `iface ${name} config ${sha256(this.files.get(`/etc/wireguard/${name}.conf`) ?? "")}`,
          `iface ${name} key ${key || "-"}`,
          `iface ${name} enabled ${wg?.enabled ? "yes" : "no"}`,
          `iface ${name} active ${wg?.active ? "yes" : "no"}`,
          ...(wg?.active ? [`iface ${name} address ${wg.address}`] : []),
          ...(wg?.active ? wg.peers.map((peer) => `iface ${name} peer ${peer}`) : []),
        ];
      }),
      `filterunit ${unit === undefined ? "-" : sha256(unit)}`,
      ...scripts.flatMap((name) => {
        const filter = this.networkFilters.get(name);
        const dropIn = this.files.get(networkFilterDropInPath(name));
        return [
          `filter ${name} script ${sha256(this.files.get(`${NETWORK_FILTER_SCRIPT_PREFIX}${name}`) ?? "")}`,
          `filter ${name} dropin ${dropIn === undefined ? "-" : sha256(dropIn)}`,
          `filter ${name} enabled ${filter?.enabled ? "yes" : "no"}`,
          `filter ${name} active ${filter?.active ? "yes" : "no"}`,
          `filter ${name} jump ${filter?.jump ? "yes" : "no"}`,
          ...(filter === undefined
            ? []
            : [`-N OPSCREW-${name}`, ...filter.rules].map((rule) => `filter ${name} rule ${rule}`)),
        ];
      }),
    ].join("\n");
  }

  /** The `network` step's removal holds (see its `verify_state`). */
  private networkRemovedOk(p: Record<string, string>): boolean {
    const iface = p.IFACE ?? "";
    const sshRule = new RegExp(`^allow in on ${iface} to any port \\d+ proto tcp$`);
    const dropIn = this.files.get(p.DROP_IN ?? "");
    return (
      !this.wireguard.has(iface) &&
      !this.files.has(p.CONFIG ?? "") &&
      !this.files.has(p.KEY_FILE ?? "") &&
      !this.ufwRules.some(
        (r) =>
          (r.rule === `allow ${p.PORT}/udp` && r.comment === p.UDP_COMMENT) ||
          (sshRule.test(r.rule) && r.comment === p.SSH_COMMENT),
      ) &&
      this.staleLocalRules(p).length === 0 &&
      (p.DROPIN_SHA256 ? dropIn !== undefined && sha256(dropIn) === p.DROPIN_SHA256 : dropIn === undefined)
    );
  }

  /** An add-on's history: its `data/` folder is there. */
  private hasHistory(dir: string): boolean {
    return (
      this.madeDirs.has(`${dir}/data`) ||
      [...this.files.keys()].some((path) => path.startsWith(`${dir}/data/`))
    );
  }

  /** The `.env` the add-on steps write: the deploy user's ids. */
  private deployIds(): string {
    const uid = this.users.get("deploy")?.uid ?? 1000;
    return `OPSCREW_DEPLOY_UID=${uid}\nOPSCREW_DEPLOY_GID=${uid}\n`;
  }

  /** The add-on's files, secrets, data folders, `.env` and masking file are there, and it runs. */
  private addonOk(p: Record<string, string>): boolean {
    const dir = p.DIR ?? "";
    if (this.files.get(`${dir}/.opscrew-files`)?.trimEnd() !== p.MANIFEST) return false;
    for (const entry of FakeHost.words(p.PLAIN)) {
      const at = entry.indexOf(":");
      if (sha256(this.files.get(`${dir}/${entry.slice(0, at)}`) ?? "") !== entry.slice(at + 1)) return false;
    }
    if (FakeHost.words(p.SECRET_FILES).some((file) => !this.files.get(`${dir}/${file}`))) return false;
    if (p.POSTGRES_HOST && this.files.get(`${dir}/${ALLOY_POSTGRES_HOST_FILE}`)?.trimEnd() !== p.POSTGRES_HOST) return false;
    if (FakeHost.words(p.STALE_FILES).some((file) => this.files.has(`${dir}/${file}`))) return false;
    if (p.DESTINATIONS && this.files.get(`${dir}/${ALLOY_DESTINATIONS_FILE}`)?.trimEnd() !== p.DESTINATIONS) return false;
    if (FakeHost.words(p.DATA_DIRS).some((data) => !this.madeDirs.has(`${dir}/${data}`))) return false;
    if (p.MASK && !this.files.has(p.MASK)) return false;
    return this.files.get(`${dir}/.env`) === this.deployIds() && this.running(p.PROJECT ?? "");
  }

  /** What the add-on step's apply does: its secrets from stdin, then its files, then up. */
  private addonApply(name: string, p: Record<string, string>, input: string): CommandResult {
    const dir = p.DIR ?? "";
    const [first = "", second = "", key = ""] = input.split("\n");
    const hub = p.TEMPLATED === "config.yml";
    // Alloy reads Grafana Cloud's token, then the monitoring login's password, each when it writes its file.
    const [cloudFile, postgresFile] = ALLOY_SECRET_FILES;
    const cloud = FakeHost.words(p.SECRET_FILES).includes(cloudFile);
    const postgres = FakeHost.words(p.SECRET_FILES).includes(postgresFile);
    const token = hub ? second : name === "alloy.apply" && !cloud ? "" : first;
    const pgpw = cloud ? second : first;
    if (name === "alloy.apply") {
      if (cloud && !/^[A-Za-z0-9+/=_.-]+$/.test(token)) return fail("No valid Grafana Cloud token arrived on standard input, so Grafana Alloy was not set up.");
      if (postgres && !/^[A-Za-z0-9]+$/.test(pgpw)) return fail("No valid password of the monitoring login arrived on standard input, so Grafana Alloy was not set up.");
    } else if (hub) {
      if (!/^[A-Za-z0-9_-]+$/.test(first)) return fail("No valid Beszel dashboard password arrived on standard input, so Beszel was not set up.");
      if (!/^[0-9a-f]{48}$/.test(token)) return fail("No valid Beszel agent token arrived on standard input, so Beszel was not set up.");
      if (!/^[A-Za-z0-9+/=]+$/.test(key)) return fail("No valid Beszel hub key arrived on standard input, so Beszel was not set up.");
    } else if (!/^[A-Za-z0-9-]+$/.test(token)) {
      return fail("No valid Beszel agent token arrived on standard input, so Beszel was not set up.");
    }
    this.madeDirs.add(dir);
    for (const data of FakeHost.words(p.DATA_DIRS)) this.madeDirs.add(`${dir}/${data}`);
    if (name === "alloy.apply") {
      if (cloud) this.files.set(`${dir}/${cloudFile}`, token);
      if (postgres) {
        this.files.set(
          `${dir}/${postgresFile}`,
          `postgresql://opscrew_monitor:${pgpw}@${p.POSTGRES_HOST}:5432/postgres?sslmode=disable`,
        );
        this.files.set(`${dir}/${ALLOY_POSTGRES_HOST_FILE}`, `${p.POSTGRES_HOST}\n`);
      }
      if (p.DESTINATIONS) this.files.set(`${dir}/${ALLOY_DESTINATIONS_FILE}`, `${p.DESTINATIONS}\n`);
      for (const stale of FakeHost.words(p.STALE_FILES)) this.files.delete(`${dir}/${stale}`);
      if (p.MASK && !this.files.has(p.MASK)) this.files.set(p.MASK, p.EMPTY_MASK ?? "");
    } else if (hub) {
      this.files.set(`${dir}/data/id_ed25519`, Buffer.from(key, "base64").toString("utf8"));
      this.files.set(`${dir}/hub.env`, `USER_EMAIL=${p.EMAIL}\nUSER_PASSWORD=${first}\n`);
      this.files.set(`${dir}/agent.env`, `TOKEN=${token}\nKEY=${p.HUB_KEY}\n`);
    } else {
      this.files.set(`${dir}/agent.env`, `TOKEN=${token}\n`);
    }
    this.files.set(`${dir}/.env`, this.deployIds());
    for (const entry of FakeHost.words(p.FILES)) {
      const at = entry.indexOf(":");
      const file = entry.slice(0, at);
      const content = Buffer.from(entry.slice(at + 1), "base64").toString("utf8");
      this.files.set(`${dir}/${file}`, file === p.TEMPLATED ? content.replaceAll(p.PLACEHOLDER ?? "", token) : content);
    }
    const project = p.PROJECT ?? "";
    this.files.set(`${dir}/.opscrew-files`, `${p.MANIFEST}\n`);
    if (!this.running(project)) this.containers.push({ name: `${project}-main-1`, project, ports: "" });
    this.volumes.set(project, 1);
    this.addonUps.set(project, (this.addonUps.get(project) ?? 0) + 1);
    return result();
  }

  /** The add-on is gone: only Beszel's `data/` stays with KEEP_DATA. */
  private addonRemovedOk(p: Record<string, string>): boolean {
    const dir = p.DIR ?? "";
    const project = p.PROJECT ?? "";
    const left = [...this.files.keys(), ...this.madeDirs].filter(
      (path) => path === dir || path.startsWith(`${dir}/`),
    );
    const allowed = (path: string) =>
      p.KEEP_DATA === "true" && (path === dir || path === `${dir}/data` || path.startsWith(`${dir}/data/`));
    return (
      !this.running(project) &&
      !this.volumes.has(project) &&
      left.every(allowed) &&
      !(p.MASK && this.files.has(p.MASK))
    );
  }

  /** The check key's scripts, as the deploy user: one line with the check's comment, or none. */
  private checkKeyScript(name: string, p: Record<string, string>): CommandResult {
    const deploy = this.users.get("deploy");
    if (deploy === undefined) return fail("The deploy user has no home directory.");
    const comment = new RegExp((p.KEY_RE ?? "").replace("[[:space:]]", "\\s"));
    const ours = (key: string) => comment.test(key);
    const remove = name.includes(".remove.");
    const ok = remove
      ? !deploy.keys.some(ours)
      : deploy.keys.filter(ours).length === 1 && deploy.keys.includes(p.LINE ?? "");
    if (name.endsWith(".check")) return this.check(ok);
    if (name.endsWith(".verify")) return this.verify(ok, p);
    deploy.keys = [...deploy.keys.filter((key) => !ours(key)), ...(remove ? [] : [p.LINE ?? ""])];
    return result();
  }

  /** Another platform's runner's own scripts, which run as deploy; `register` reads three lines. */
  private platformRunnerScript(name: string, p: Record<string, string>, input: string): CommandResult {
    const app = p.APP ?? "";
    const runner = this.runners.get(app);
    if (name === "platform-runner.download.apply") {
      if (!this.runnerPrepared) {
        return fail("/srv/runners is missing or not deploy's, so OpsCrew did not install the runner.");
      }
      this.runnerLog.push(`download ${p.BINARY_URL}`);
      return result();
    }
    if (name === "platform-runner.discard.apply") {
      this.runnerLog.push("discard");
      return result();
    }
    if (name === "platform-runner.apply") {
      const [token = "", id = ""] = input.split("\n");
      if (!token) return fail("No runner token arrived on standard input, so OpsCrew did not change the runner.");
      this.runnerLog.push(`install ${p.PLATFORM} ${p.URL} ${p.NAME} ${p.LABEL} ${p.VERSION}`);
      this.runners.set(app, {
        platform: p.PLATFORM as NonNullable<FakeRunner["platform"]>,
        registered: true,
        active: true,
        version: p.VERSION ?? "",
        label: p.LABEL ?? "",
        url: p.URL ?? "",
        // Gitea's runner learns its id when it registers.
        id: id || "77",
      });
      return result();
    }
    if (name === "platform-runner.remove.apply") {
      this.runners.delete(app);
      return result();
    }
    const removed = name.includes(".remove.");
    const ok = removed
      ? runner === undefined
      : runner?.registered === true &&
        runner.active &&
        runner.platform === p.PLATFORM &&
        runner.version === p.VERSION &&
        runner.label === p.LABEL &&
        runner.url === p.URL &&
        runnerUnitSha256(app, runner) === p.UNIT_SHA256;
    const previous = removed
      ? undefined
      : { installed: runner?.registered ?? false, runners: this.dirs.has(RUNNERS_DIR) ? "present" : "absent" };
    // Registered again (REWRITE): the check never skips the apply, as on a server.
    return name.endsWith("check")
      ? this.check(ok && p.REWRITE !== "true", previous)
      : this.verify(ok, p);
  }

  /** The app's GitHub Actions runner's own scripts, which run as deploy. */
  private runnerScript(name: string, p: Record<string, string>, input: string): CommandResult {
    const app = p.APP ?? "";
    switch (name) {
      case "github-runner.check":
      case "github-runner.verify": {
        const runner = this.runners.get(app);
        // The version as a number (2.338.0 -> 2_338_000): the fake's versions have small parts.
        const value = (version: string) =>
          version.split(".").reduce((sum, part) => sum * 1000 + Number(part), 0);
        const newEnough = value(runner?.version ?? "0.0.0") >= value(p.VERSION ?? "");
        const ok =
          runner !== undefined &&
          runner.registered &&
          runner.active &&
          runnerUnitSha256(app, runner) === p.UNIT_SHA256 &&
          newEnough &&
          runner.label === p.LABEL &&
          runner.url === p.URL;
        const previous = { installed: runner?.registered ?? false, runners: this.dirs.has(RUNNERS_DIR) ? "present" : "absent" };
        return name.endsWith("check") ? this.check(ok, previous) : this.verify(ok, p);
      }
      case "github-runner.apply": {
        if (!(input.split("\n")[0] ?? "")) {
          return fail("No registration token arrived on standard input, so OpsCrew did not change the runner.");
        }
        if (!this.runnerPrepared) {
          return fail("/srv/runners is missing or not deploy's, so OpsCrew did not install the runner.");
        }
        // Installed again over its folder and registered again (--replace), the service restarted.
        this.runnerLog.push(`register ${p.URL} ${p.NAME} ${p.LABEL} ${p.VERSION} from ${p.ARCHIVE_URL}`);
        this.runners.set(app, {
          registered: true,
          active: true,
          version: p.VERSION ?? "",
          label: p.LABEL ?? "",
          url: p.URL ?? "",
        });
        return result();
      }
      case "github-runner.remove.check":
      case "github-runner.remove.verify": {
        const ok = !this.runners.has(app);
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "github-runner.remove.apply": {
        if (!(input.split("\n")[0] ?? "")) {
          return fail("No remove token arrived on standard input, so OpsCrew did not change the runner.");
        }
        const unregistered = this.runners.get(app)?.registered === true && !this.unregisterFails;
        if (unregistered) this.runnerLog.push(`unregister ${app}`);
        this.runners.delete(app);
        this.runnerSops.delete(app);
        return result(`runner.unregistered=${unregistered}\n`);
      }
    }
    throw new Error(`fake host: unknown runner script ${name}`);
  }

  /** Simulates the `runner-sops` host step (FR-11608, D5, D7). */
  private runnerSopsScript(name: string, p: Record<string, string>): CommandResult {
    const app = p.APP ?? "";
    const existing = this.runnerSops.get(app);
    switch (name) {
      case "runner-sops.check":
      case "runner-sops.verify": {
        const ok =
          existing !== undefined &&
          existing.identity.length > 0 &&
          existing.keyMode === "600" &&
          existing.recipient.startsWith("age1") &&
          (p.KIND === "age" || existing.sopsSha256 === (p.SOPS_SHA256 ?? ""));
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "runner-sops.apply": {
        if (!this.runnerPrepared) {
          return fail(
            "/srv/runners is missing or not writable by deploy, so OpsCrew did not install sops.",
          );
        }
        const made = existing ?? {
          ...generateAgeIdentity(undefined, { postQuantum: false }),
          keyMode: "600",
          sopsSha256: p.SOPS_SHA256 ?? "",
        };
        const next = {
          identity: made.identity,
          recipient: made.recipient,
          keyMode: "600",
          sopsSha256: p.KIND === "age" ? (existing?.sopsSha256 ?? "") : (p.SOPS_SHA256 ?? ""),
        };
        this.runnerSops.set(app, next);
        return result(`runner.ageRecipient=${next.recipient}\n`);
      }
      case "runner-sops.remove.check":
      case "runner-sops.remove.verify": {
        const ok = !this.runnerSops.has(app) && !this.runnerKeys.has(app);
        return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
      }
      case "runner-sops.remove.apply": {
        const keys = this.runnerKeys.get(app);
        const lines = [
          ...(existing === undefined
            ? []
            : [
                existing.sopsSha256 === ""
                  ? `runner.removedKey=age ${existing.recipient}`
                  : `runner.removedAgeRecipient=${existing.recipient}`,
              ]),
          ...(keys?.gpg === undefined
            ? []
            : [`runner.removedKey=gpg ${keys.gpg.fingerprint} ${keys.gpg.email}`]),
          ...[...(keys?.given.keys() ?? [])].map((key) => `runner.removedKey=given ${key}`),
        ];
        this.runnerSops.delete(app);
        this.runnerKeys.delete(app);
        return result(lines.map((line) => `${line}\n`).join(""));
      }
    }
    throw new Error(`fake host: unknown runner-sops script ${name}`);
  }

  /** Simulates the kinds `gpg` and `given` of the `runner-sops` step (feature 127). */
  private runnerKeyScript(name: string, p: Record<string, string>, input: string): CommandResult {
    const app = p.APP ?? "";
    const keys = this.runnerKeys.get(app) ?? { given: new Map<string, string>() };
    const given = `${(p.KEYS_DIR ?? "").split("/").at(-1)} ${p.KEY_ID}`;
    if (name !== "runner-sops.apply") {
      const ok = p.KIND === "gpg" ? this.gpg && keys.gpg !== undefined : keys.given.has(given);
      return name.endsWith("check") ? this.check(ok) : this.verify(ok, p);
    }
    if (p.KIND === "gpg") {
      if (!this.gpg) return fail("This runner has no program gpg.");
      keys.gpg ??= {
        fingerprint: sha256(app).slice(0, 40).toUpperCase(),
        email: `opscrew-runner-${sha256(app).slice(0, 8)}@${app}.invalid`,
        publicKey: [
          "-----BEGIN PGP PUBLIC KEY BLOCK-----",
          "",
          Buffer.from(sha256(app)).toString("base64"),
          "-----END PGP PUBLIC KEY BLOCK-----",
        ].join("\n"),
      };
      this.runnerKeys.set(app, keys);
      const { fingerprint, email, publicKey } = keys.gpg;
      return result(
        `runner.gpgKey=${fingerprint} ${email} ${Buffer.from(publicKey).toString("base64")}\n`,
      );
    }
    const line = input.trim();
    if (line === "") return fail("The key didn't arrive on standard input, so nothing was written.");
    keys.given.set(given, line);
    this.runnerKeys.set(app, keys);
    return result();
  }

  private deadMan(action: string, step: string, p: Record<string, string>): CommandResult {
    if (action === "arm") {
      this.timers.get(step)?.();
      this.armedSeconds.push(Number(p.DELAY));
      if (step === "sshd") {
        const before = this.files.get(SSHD_DROP_IN);
        this.timers.set("sshd", () => {
          if (before === undefined) this.files.delete(SSHD_DROP_IN);
          else this.files.set(SSHD_DROP_IN, before);
          this.sshdReloads += 1;
          this.timers.delete("sshd");
        });
      } else if (step === "ssh-firewall") {
        // The undo puts OpsCrew's rules from before back, or removes its table, unit and rules.
        const rules = this.files.get(SSH_FIREWALL_RULES);
        const firewall = { ...this.sshFirewall };
        this.timers.set("ssh-firewall", () => {
          if (rules === undefined) {
            this.files.delete(SSH_FIREWALL_RULES);
            this.files.delete(SSH_FIREWALL_UNIT);
            this.sshFirewall = { table: null, enabled: false };
          } else {
            this.files.set(SSH_FIREWALL_RULES, rules);
            this.sshFirewall = firewall;
          }
          this.timers.delete("ssh-firewall");
        });
      } else if (step === "private-interface") {
        // The undo puts OpsCrew's file from before back, or takes it and the address away.
        const file = this.files.get(PRIVATE_INTERFACE_FILE);
        const interfaces = new Map(this.privateInterfaces);
        this.timers.set("private-interface", () => {
          if (file === undefined) this.files.delete(PRIVATE_INTERFACE_FILE);
          else this.files.set(PRIVATE_INTERFACE_FILE, file);
          this.privateInterfaces = interfaces;
          this.timers.delete("private-interface");
        });
      } else if (step === "server-firewall") {
        // The undo puts both firewall.nft and firewall-networks.json (or its absence) back and reloads.
        const rules = this.files.get(SERVER_FIREWALL_RULES);
        const networks = this.files.get(SERVER_FIREWALL_NETWORKS_FILE);
        const table = this.serverFirewall.table;
        this.timers.set("server-firewall", () => {
          if (rules === undefined) this.files.delete(SERVER_FIREWALL_RULES);
          else this.files.set(SERVER_FIREWALL_RULES, rules);
          if (networks === undefined) this.files.delete(SERVER_FIREWALL_NETWORKS_FILE);
          else this.files.set(SERVER_FIREWALL_NETWORKS_FILE, networks);
          this.serverFirewall.table = table;
          this.serverFirewall.reloads += 1;
          this.timers.delete("server-firewall");
        });
      } else {
        const active = this.ufwActive;
        const rules = this.ufwRules.map((rule) => ({ ...rule }));
        const defaults = { ...this.ufwDefaults };
        this.timers.set("ufw", () => {
          this.ufwActive = active;
          this.ufwRules = rules;
          this.ufwDefaults = defaults;
          this.ufwLog.push("restored");
          this.timers.delete("ufw");
        });
      }
      return result("armed\n");
    }
    if (action === "cancel") {
      if (this.fireBeforeCancel) {
        this.timers.get(step)?.();
        return result("fired\n");
      }
      const pending = this.timers.has(step);
      this.timers.delete(step);
      return result(pending ? "cancelled\n" : "fired\n");
    }
    this.timers.get(step)?.();
    return result("restored\n");
  }
}

/**
 * Puts the app's runtime on the fake (as a deploy would): its web container and kamal-proxy
 * service, its files, its site and data, and the shared edge when it is not there yet (Caddy
 * publishing the web ports in public mode, kamal-proxy, their network and volume).
 */
export function deployApp(fake: FakeHost, app: string, access: "public" | "tunnel" = "public"): void {
  fake.containers.push({ name: `${app}-web-1`, project: app, ports: "" });
  fake.proxyServices.add(app);
  if (!fake.containers.some((container) => container.project === EDGE_PROJECT)) {
    fake.containers.push(
      {
        name: `${EDGE_PROJECT}-caddy-1`,
        project: EDGE_PROJECT,
        ports: access === "public" ? "0.0.0.0:80->80/tcp, [::]:80->80/tcp, 0.0.0.0:443->443/tcp" : "",
      },
      { name: `${EDGE_PROJECT}-kamal-proxy-1`, project: EDGE_PROJECT, ports: "" },
    );
    if (access === "public") {
      fake.listeners.push(
        { proto: "tcp", address: "0.0.0.0", port: 80, process: "docker-proxy" },
        { proto: "tcp", address: "0.0.0.0", port: 443, process: "docker-proxy" },
      );
    }
    fake.volumes.set(EDGE_PROJECT, 1);
    fake.networks.add(EDGE_PROJECT);
    fake.files.set(`${EDGE_DIR}/compose.yaml`, `name: ${EDGE_PROJECT}\nservices: {}\n`);
  }
  const edgeDir = fake.dirs.get(EDGE_DIR);
  if (edgeDir) edgeDir.entries = 2;
  fake.files.set(`${EDGE_DIR}/sites/${app}.caddy`, `${app}.example.com {\n}\n`);
  const appDir = fake.dirs.get(`/srv/apps/${app}`);
  if (appDir) {
    appDir.entries = 3;
    const file = (content: string, mode: string) => ({ content, owner: "deploy", group: "deploy", mode });
    fake.appFiles.set(
      app,
      new Map([
        ["compose.yaml", file(`name: ${app}\nservices: {}\n`, "644")],
        [".env", file(`APP_IMAGE=ghcr.io/acme/${app}@sha256:0\n`, "644")],
        ["app.env", file("NODE_ENV=production\n", "600")],
      ]),
    );
  }
  const dataDir = fake.dirs.get(`/srv/data/${app}`);
  if (dataDir) dataDir.entries = 1;
}

export { BACKUP_DIR };
