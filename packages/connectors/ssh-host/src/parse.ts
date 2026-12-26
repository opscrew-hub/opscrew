/**
 * Parsers for the output of the fixed, read-only inspection commands. They never throw on odd
 * output: unknown lines are ignored and missing values fall back to "unknown" defaults, which
 * the planner treats conservatively.
 */
import { sha256Hex } from "@opscrew/core";
import {
  ALLOY_DESTINATIONS,
  type AlloyDestination,
  APPS_DIR,
  DATA_DIR,
  DOCKER_WITHOUT_32BIT,
  HASHED_RUNTIME_FILES,
  RUNNERS_DIR,
  RUNTIME_FILE_NAMES,
  type RuntimeFileName,
  SHARED_DIRS,
} from "./constants";
import type { DataVolumeFacts } from "./data-volume";
import {
  type AppRecord,
  AppRecordSchema,
  type DirFact,
  DnsUpdaterConfigSchema,
  type DnsUpdaterFact,
  type DnsUpdaterFiles,
  GameDataEntrySchema,
  type HostFacts,
  type Listener,
  type NetworkFacts,
  type RunnerFact,
  type RuntimeFileFact,
  ServiceEnvFileSchema,
  type StorageDevice,
  type WebFilterRules,
} from "./facts";
import { canonicalIpv4Cidr, canonicalSshSource, ipv4Value, ipv6Value } from "./ip-parse";
import { linuxGsmUser } from "./linuxgsm";
import type { NetworkFilterRule } from "./network-filter";
import type { StorageFacts } from "./storage";

export { canonicalIpv4Cidr, canonicalSshSource, ipv4Value, ipv6Value };

import { runnerUnitText } from "./runner-unit";
import {
  AddonFileNameSchema,
  AppNameSchema,
  RecipePathSchema,
  ServiceNameSchema,
  StackPathSchema,
} from "./types";

/** Output of one inspection section: its text and the exit code of its command. */
export interface Section {
  text: string;
  exit: number;
}

export const SECTION_MARK = "@@opscrew-section ";
export const EXIT_MARK = "@@opscrew-exit ";

/** Splits the inspection script's output into its sections. */
export function splitSections(output: string): Map<string, Section> {
  const sections = new Map<string, Section>();
  let name: string | undefined;
  let lines: string[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith(SECTION_MARK)) {
      name = line.slice(SECTION_MARK.length).trim();
      lines = [];
      continue;
    }
    if (line.startsWith(EXIT_MARK) && name !== undefined) {
      while (lines.length > 0 && lines[lines.length - 1]?.trim() === "") lines.pop();
      const exit = Number.parseInt(line.slice(EXIT_MARK.length).trim(), 10);
      sections.set(name, { text: lines.join("\n"), exit: Number.isNaN(exit) ? 1 : exit });
      name = undefined;
      continue;
    }
    if (name !== undefined) lines.push(line);
  }
  return sections;
}

/** Non-empty, trimmed lines. */
export function linesOf(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** `/etc/os-release` key/value pairs (quotes removed). */
export function parseOsRelease(text: string): HostFacts["os"] {
  const values = new Map<string, string>();
  for (const line of linesOf(text)) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (!match?.[1]) continue;
    let value = match[2] ?? "";
    if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
    values.set(match[1], value);
  }
  return {
    id: (values.get("ID") ?? "").toLowerCase(),
    versionId: values.get("VERSION_ID") ?? "",
    prettyName: values.get("PRETTY_NAME") ?? "",
  };
}

function toNumber(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** `free -b`: total memory in bytes. */
export function parseFree(text: string): number {
  for (const line of linesOf(text)) {
    if (!line.startsWith("Mem:")) continue;
    // Mem: total used free shared buff/cache available
    return toNumber(line.split(/\s+/)[1]);
  }
  return 0;
}

/** `df -P -B1 /`: available bytes of the root filesystem. */
export function parseDf(text: string): number {
  const rows = linesOf(text).filter((line) => !line.startsWith("Filesystem"));
  return toNumber(rows[rows.length - 1]?.split(/\s+/)[3]);
}

/** `ssh -V` (`OpenSSH_9.6p1 Ubuntu-3ubuntu13.14, OpenSSL ...`): `9.6`, or null. */
export function parseOpensshVersion(text: string): string | null {
  return /^OpenSSH_(\d+\.\d+)/m.exec(text)?.[1] ?? null;
}

/**
 * `sshd -T`: the effective settings OpsCrew cares about (`allowTcpForwarding` is the global value,
 * without Match blocks); null when the output is unusable.
 */
export function parseSshdT(
  text: string,
): Omit<NonNullable<HostFacts["sshd"]>, "dropInIncluded" | "dropIn" | "version"> | null {
  const values = new Map<string, string[]>();
  for (const line of linesOf(text)) {
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    const key = line.slice(0, space).toLowerCase();
    const list = values.get(key) ?? [];
    list.push(line.slice(space + 1).trim());
    values.set(key, list);
  }
  const ports = (values.get("port") ?? [])
    .map((value) => Number.parseInt(value, 10))
    .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
  if (ports.length === 0) return null;
  const first = (key: string, fallback: string) => values.get(key)?.[0]?.toLowerCase() ?? fallback;
  const words = (key: string) => (values.get(key) ?? []).flatMap((value) => value.split(/\s+/));
  const rootLogin = first("permitrootlogin", "prohibit-password");
  // `listenaddress 0.0.0.0:2222` or `listenaddress [::]:22` (sshd -T always names the port).
  const listenPorts = (values.get("listenaddress") ?? [])
    .map((value) => Number.parseInt(/:(\d{1,5})(?:\s|$)/.exec(value)?.[1] ?? "", 10))
    .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
  return {
    ports: [...new Set(ports)].sort((a, b) => a - b),
    listenPorts: [...new Set(listenPorts)].sort((a, b) => a - b),
    passwordAuthentication: first("passwordauthentication", "yes") === "yes",
    kbdInteractiveAuthentication:
      first("kbdinteractiveauthentication", first("challengeresponseauthentication", "yes")) ===
      "yes",
    permitRootLogin: rootLogin === "without-password" ? "prohibit-password" : rootLogin,
    authenticationMethods: first("authenticationmethods", "any"),
    allowUsers: words("allowusers"),
    allowGroups: words("allowgroups"),
    denyUsers: words("denyusers"),
    denyGroups: words("denygroups"),
    authorizedKeysCommand: !["", "none"].includes(first("authorizedkeyscommand", "none")),
    allowTcpForwarding: first("allowtcpforwarding", "yes"),
  };
}

/** Every owner tuple must parse and map to a single managed cgroup. Names are display-only. */
function socketGame(
  owners: string,
  members: ReadonlyMap<string, string | null>,
): string | undefined {
  const tuples = /^users:\(\((.+)\)\)$/.exec(owners)?.[1];
  if (!tuples) return undefined;
  let app: string | undefined;
  for (const tuple of tuples.split("),(")) {
    const pid = /^"[^"]+",pid=([1-9]\d*),fd=\d+$/.exec(tuple)?.[1];
    const member = pid && members.get(pid);
    if (!member || (app !== undefined && app !== member)) return undefined;
    app = member;
  }
  return app;
}

/** `ss -H -ltnup`: listening TCP and UDP sockets with the first process name. */
export function parseSs(text: string, linuxGsmPids = ""): Listener[] {
  const members = new Map<string, string | null>();
  for (const line of linesOf(linuxGsmPids)) {
    const [app, user, pid, extra] = line.split(" ");
    if (
      !app ||
      !APP_NAME_RE.test(app) ||
      user !== linuxGsmUser(app) ||
      !pid ||
      !/^[1-9]\d*$/.test(pid) ||
      extra !== undefined
    ) {
      members.clear();
      break;
    }
    const previous = members.get(pid);
    members.set(pid, previous === undefined || previous === app ? app : null);
  }
  const listeners: Listener[] = [];
  for (const line of linesOf(text)) {
    const cols = line.split(/\s+/);
    const proto = cols[0];
    if (proto !== "tcp" && proto !== "udp") continue;
    const local = cols[4] ?? "";
    const colon = local.lastIndexOf(":");
    if (colon < 0) continue;
    const port = Number.parseInt(local.slice(colon + 1), 10);
    if (!Number.isInteger(port)) continue;
    const process = /users:\(\("([^"]+)"/.exec(line)?.[1] ?? "";
    const linuxGsmApp = members.size ? socketGame(cols.slice(6).join(" "), members) : undefined;
    listeners.push({
      proto,
      address: local.slice(0, colon),
      port,
      process,
      ...(linuxGsmApp === undefined ? {} : { linuxGsmApp }),
    });
  }
  return listeners;
}

/** The UDP ports of `listeners`, sorted, each once. */
export function udpPorts(listeners: readonly Listener[]): number[] {
  const ports = listeners.filter((l) => l.proto === "udp").map((l) => l.port);
  return [...new Set(ports)].sort((a, b) => a - b);
}

/** `ip -o link show type wireguard`: the interfaces' names. */
export function parseWireguardLinks(text: string): string[] {
  return linesOf(text).flatMap((line) => {
    const name = /^\d+:\s+([^\s:@]+)(?:@\S+)?:/.exec(line)?.[1];
    return name === undefined ? [] : [name];
  });
}

/**
 * The private networks' section (see `NETWORK_SNIPPET`): `dropin <sha256|->`,
 * `iface <name> <config|key|enabled|active|address|peer> <value>`, `filterunit <sha256|->` and
 * `filter <name> <script|dropin|enabled|active|jump|rule> <value>` lines (a rule's value is an
 * `iptables -S` line of its chain).
 */
export function parseNetworkState(text: string): NetworkFacts {
  let dropIn: string | null = null;
  let filterUnit: string | null = null;
  const interfaces = new Map<string, NetworkFacts["interfaces"][number]>();
  const filters = new Map<string, NetworkFacts["filters"][number] & { lines: string[] }>();
  const sha = (value: string) => (/^[0-9a-f]{64}$/.test(value) ? value : null);
  for (const line of linesOf(text)) {
    const [kind, name = "", field, value = ""] = line.split(/\s+/);
    if (kind === "dropin") {
      dropIn = sha(name);
      continue;
    }
    if (kind === "filterunit") {
      filterUnit = sha(name);
      continue;
    }
    if (kind === "filter" && name !== "") {
      const item = filters.get(name) ?? {
        name,
        script: null,
        dropIn: null,
        enabled: false,
        active: false,
        jump: false,
        rules: [],
        lines: [],
      };
      if (field === "script") item.script = sha(value);
      else if (field === "dropin") item.dropIn = sha(value);
      else if (field === "enabled") item.enabled = value === "yes";
      else if (field === "active") item.active = value === "yes";
      else if (field === "jump") item.jump = value === "yes";
      else if (field === "rule") item.lines.push(line.slice(line.indexOf(" rule ") + 6));
      filters.set(name, item);
      continue;
    }
    if (kind !== "iface" || name === "") continue;
    const item = interfaces.get(name) ?? {
      name,
      config: "",
      publicKey: null,
      enabled: false,
      active: false,
      addresses: [],
      peers: [],
      presharedPeers: [],
    };
    if (field === "config") item.config = value;
    else if (field === "key") item.publicKey = value === "-" ? null : value;
    else if (field === "enabled") item.enabled = value === "yes";
    else if (field === "active") item.active = value === "yes";
    else if (field === "address") item.addresses.push(value);
    else if (field === "peer") item.peers.push(value);
    else if (field === "pskpeer" && value !== "") {
      if (item.presharedPeers === undefined) item.presharedPeers = [];
      item.presharedPeers.push(value);
    }
    interfaces.set(name, item);
  }
  return {
    dropIn,
    interfaces: [...interfaces.values()],
    filterUnit,
    filters: [...filters.values()].map(({ lines, ...item }) => ({
      ...item,
      rules: parseNetworkFilterRules(lines, item.name === "tailscale0" ? "tailscale0" : undefined),
    })),
  };
}

/** Route types `ip route` may print before a route's destination. */
const ROUTE_TYPES = new Set([
  "unicast",
  "local",
  "broadcast",
  "multicast",
  "anycast",
  "throw",
  "unreachable",
  "prohibit",
  "blackhole",
  "nat",
]);

/**
 * `ip -4 route show` (the main table): each route other than the default one, as
 * `<network> dev <interface>` (`<network>` alone without a device), the network as
 * {@link canonicalIpv4Cidr} gives it. A multipath route's `nexthop` lines are skipped.
 */
export function parseIpv4Routes(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    if (/^\s/.test(line)) return [];
    const words = line.trim().split(/\s+/);
    const destination = words[ROUTE_TYPES.has(words[0] ?? "") ? 1 : 0] ?? "";
    const network = canonicalIpv4Cidr(destination);
    if (network === null || network === "0.0.0.0/0") return [];
    const dev = words.indexOf("dev");
    const device = dev >= 0 ? words[dev + 1] : undefined;
    return [device === undefined ? network : `${network} dev ${device}`];
  });
}

/** True when a listening address is only reachable from the server itself. */
export function isLoopback(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  return (
    bare.startsWith("127.") ||
    bare === "::1" ||
    bare === "localhost" ||
    bare.startsWith("::ffff:127.")
  );
}

/** Lines of `name state` pairs (from `systemctl is-active` loops). */
export function parsePairs(text: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const line of linesOf(text)) {
    const [name, ...rest] = line.split(/\s+/);
    if (name) pairs.set(name, rest.join(" "));
  }
  return pairs;
}

/** `ufw show added`: rules without the leading `ufw `, with their comment when present. */
export function parseUfwAdded(text: string): HostFacts["firewall"]["ufwRules"] {
  const rules: HostFacts["firewall"]["ufwRules"] = [];
  for (const line of linesOf(text)) {
    if (!line.startsWith("ufw ")) continue;
    const match = /^ufw (.*?)(?: comment '((?:[^'\\]|\\.)*)')?$/.exec(line);
    if (!match?.[1]) continue;
    rules.push({ rule: match[1].trim(), comment: match[2] ?? null });
  }
  return rules;
}

/** `dpkg-query -W -f='${Package}|${Status}|${Version}\n'`: installed packages and versions. */
export function parseDpkg(text: string): Map<string, string> {
  const installed = new Map<string, string>();
  for (const line of linesOf(text)) {
    const [name, status, version] = line.split("|");
    if (name && status && / installed$/.test(status)) installed.set(name, version ?? "");
  }
  return installed;
}

/**
 * Docker Engine version from a Debian package version (`5:28.5.1-1~ubuntu.24.04~noble`) or the
 * version the daemon reports (`28.5.1`).
 */
export function engineVersion(packageVersion: string): string | null {
  const match = /^(?:\d+:)?(\d+\.\d+\.\d+)/.exec(packageVersion.trim());
  return match?.[1] ?? null;
}

/** True for exactly the Docker Engine in which 32-bit programs cannot use the network (#653). */
export function dockerStops32Bit(version: string | null | undefined): boolean {
  return engineVersion(version ?? "") === DOCKER_WITHOUT_32BIT;
}

/** Major version number of `28.5.1`, or 0 when unknown. */
export function majorOf(version: string | null): number {
  const major = Number.parseInt(version ?? "", 10);
  return Number.isInteger(major) ? major : 0;
}

/**
 * `docker ps -a --format '{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Ports}}|{{.State}}|{{.Networks}}'`
 * (all containers, running or not).
 */
export function parseContainers(text: string): HostFacts["containers"] {
  return linesOf(text).flatMap((line) => {
    const fields = line.split("|");
    if (fields.length < 4) return [];
    const [name, project] = fields;
    if (!name) return [];
    if (fields.length === 4) {
      const ports = fields[2] ?? "";
      const state = fields[3] ?? "";
      return [{ name, project: project ?? "", ports, running: state === "running" }];
    }
    const networksRaw = fields[fields.length - 1] ?? "";
    const state = fields[fields.length - 2] ?? "";
    const ports = fields.slice(2, -2).join("|");
    const networks = networksRaw
      .split(",")
      .map((network) => network.trim())
      .filter((network) => network !== "");
    return [{ name, project: project ?? "", ports, running: state === "running", networks }];
  });
}

/** Directory services on the `passwd:` line of `/etc/nsswitch.conf` (sss, ldap, winbind, nis). */
export function parseNsswitchPasswd(text: string): string[] {
  const line = linesOf(text).find((item) => /^passwd:/.test(item)) ?? "";
  const sources = line
    .replace(/^passwd:/, "")
    .replace(/\[[^\]]*\]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  return [...new Set(sources.filter((source) => /^(sss|ldap|winbind|nis|nisplus)$/.test(source)))];
}

const UFW_POLICY: Readonly<Record<string, string>> = {
  ACCEPT: "allow",
  DROP: "deny",
  REJECT: "reject",
};

/** `/etc/default/ufw` policies as ufw words (`allow`, `deny`, `reject`); null when unreadable. */
export function parseUfwDefaults(text: string): HostFacts["firewall"]["ufwDefaults"] {
  const value = (key: string) => {
    const match = new RegExp(`^DEFAULT_${key}_POLICY="?([A-Z]+)"?`, "m").exec(text);
    return match?.[1] ? UFW_POLICY[match[1]] : undefined;
  };
  const incoming = value("INPUT");
  const outgoing = value("OUTPUT");
  const routed = value("FORWARD");
  if (!incoming || !outgoing || !routed) return null;
  return { incoming, outgoing, routed };
}

/** dockerd flags in `systemctl show -p ExecStart docker` that daemon.json would also set. */
export function dockerdFlags(text: string): string[] {
  const found = text.match(/--(log-driver|log-opt|live-restore|no-new-privileges)\b/g) ?? [];
  return [...new Set(found)];
}

/** What a ufw rule (as in `ufw show added`, without `ufw `) does for a port. */
export interface UfwCoverage {
  /** The rule lets the port in (allow or limit, incoming). */
  covers: boolean;
  /** Only from some addresses (`from <source>` other than `any`). */
  limitedSource: boolean;
  /** A `limit` (rate-limited) rule. */
  rateLimited: boolean;
}

/** Port specs (`22`, `22/tcp`, `20:30/tcp`, `22,80/tcp`) and the protocol they apply to. */
function portSpecCovers(spec: string, port: number, proto: "tcp" | "udp"): boolean {
  const [ports = "", specProto] = spec.split("/");
  if (specProto !== undefined && specProto !== proto) return false;
  return ports.split(",").some((part) => {
    const [low, high] = part.split(":").map((value) => Number.parseInt(value, 10));
    if (low === undefined || Number.isNaN(low)) return false;
    return high === undefined || Number.isNaN(high) ? port === low : port >= low && port <= high;
  });
}

/** Application profiles and service names that mean SSH on port 22. */
const SSH_NAMES = new Set(["openssh", "ssh"]);

/**
 * Whether an added ufw rule lets `port/proto` in. Understands the simple syntax (`allow 22/tcp`,
 * `limit ssh`, `allow OpenSSH`) and the full one (`allow from 10.0.0.0/8 to any port 22 proto tcp`).
 */
export function ufwRuleCovers(rule: string, port: number, proto: "tcp" | "udp"): UfwCoverage {
  const none = { covers: false, limitedSource: false, rateLimited: false };
  const words = rule.trim().split(/\s+/);
  const action = words.shift();
  if (action !== "allow" && action !== "limit") return none;
  if (words[0] === "in") words.shift();
  if (words[0] === "out") return none;
  const rateLimited = action === "limit";
  if (!words.includes("from") && !words.includes("to") && !words.includes("on")) {
    const spec = words.join(" ");
    if (words.length !== 1) return none;
    const covers = SSH_NAMES.has(spec.toLowerCase())
      ? port === 22 && proto === "tcp"
      : portSpecCovers(spec, port, proto);
    return { covers, limitedSource: false, rateLimited };
  }
  const after = (key: string, from = 0) => {
    const index = words.indexOf(key, from);
    return index >= 0 ? words[index + 1] : undefined;
  };
  const ruleProto = after("proto");
  if (ruleProto !== undefined && ruleProto !== proto) return none;
  const toIndex = words.indexOf("to");
  const destPort = toIndex >= 0 ? after("port", toIndex) : undefined;
  const app = toIndex >= 0 ? after("app", toIndex) : undefined;
  let covers: boolean;
  if (destPort !== undefined) covers = portSpecCovers(destPort, port, proto);
  else if (app !== undefined) covers = SSH_NAMES.has(app.toLowerCase()) && port === 22;
  else covers = true; // no destination port: every port
  const fromIndex = words.indexOf("from");
  const source = fromIndex >= 0 ? words[fromIndex + 1] : undefined;
  // `from X port N`: only connections from that source port.
  const sourcePort = fromIndex >= 0 && words[fromIndex + 2] === "port";
  const destination = toIndex >= 0 ? words[toIndex + 1] : undefined;
  // A source address or port, a destination address other than `any`, or an interface
  // (`on eth0`) narrows the rule: it does not open the port to every address.
  const limitedSource =
    (source !== undefined && source !== "any") ||
    sourcePort ||
    (destination !== undefined && destination !== "any") ||
    words.includes("on");
  return { covers, limitedSource, rateLimited };
}

/** Services of /etc/services that rules name, with their port, so none of these is unknown. */
const SERVICE_PORTS: Readonly<Record<string, number>> = {
  ssh: 22,
  openssh: 22,
  http: 80,
  https: 443,
};
/**
 * The loopback interface, container bridges and VPN interfaces (WireGuard, Tailscale, ZeroTier's
 * `zt…`, and `tun` and `tap` as OpenVPN names them): nobody on the internet uses them.
 */
const PRIVATE_INTERFACE =
  /^(?:lo|docker0|br-[0-9a-f]{12}|wg[\w-]*|tailscale\d+|tun\d+|tap\d+|zt[a-z0-9]+)$/;

/** Every address or most of them: `0.0.0.0/0`, `::/0`, or one half of either. */
function wideSource(source: string): boolean {
  if (source === "any") return true;
  const [address = "", prefix] = source.split("/");
  if (prefix === undefined) return false;
  const bits = Number(prefix);
  return Number.isInteger(bits) && bits < (address.includes(":") ? 16 : 8);
}

/**
 * Whether a `ufw` rule lets the internet reach `port/proto`, for a port that must stay closed.
 * Unlike {@link ufwRuleCovers}, which asks whether a port is open enough, only what surely keeps
 * the internet out counts: some source addresses, the loopback address, or an interface that is
 * private (`privateInterfaces` are the server's own VPNs). `unknown`: the rule names an application
 * profile or a service whose ports the rule doesn't show.
 */
export function ufwRuleExposes(
  rule: string,
  port: number,
  proto: "tcp" | "udp",
  privateInterfaces: readonly string[] = [],
): "open" | "closed" | "unknown" {
  const words: string[] = rule.trim().match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
  const action = words.shift();
  if (action !== "allow" && action !== "limit") return "closed";
  if (words[0] === "out") return "closed";
  if (words[0] === "in") words.shift();
  const after = (key: string, from = 0) => {
    const index = words.indexOf(key, from);
    return index >= 0 ? words[index + 1] : undefined;
  };
  const named = (name: string) => {
    const known = SERVICE_PORTS[name.toLowerCase()];
    if (known === undefined) return "unknown" as const;
    return known === port && proto === "tcp" ? ("open" as const) : ("closed" as const);
  };
  const ports = (spec: string) =>
    /^[\d:,]+(?:\/(?:tcp|udp))?$/.test(spec)
      ? portSpecCovers(spec, port, proto)
        ? ("open" as const)
        : ("closed" as const)
      : named(spec);
  if (!["from", "to", "on"].some((word) => words.includes(word))) return ports(words.join(" "));
  const ruleProto = after("proto");
  if (ruleProto !== undefined && ruleProto !== proto) return "closed";
  const face = after("on");
  if (face !== undefined && (PRIVATE_INTERFACE.test(face) || privateInterfaces.includes(face))) {
    return "closed";
  }
  if (!wideSource(after("from") ?? "any")) return "closed";
  const toIndex = words.indexOf("to");
  if (toIndex < 0) return "open";
  if (/^(?:127\.|::1(?:\/|$))/.test(words[toIndex + 1] ?? "")) return "closed";
  const fromIndex = words.indexOf("from", toIndex);
  const destination = words.slice(toIndex, fromIndex < 0 ? undefined : fromIndex);
  const place = (key: string) => {
    const index = destination.indexOf(key);
    return index < 0 ? undefined : destination[index + 1];
  };
  const app = place("app");
  if (app !== undefined) return named(app);
  const spec = place("port");
  return spec === undefined ? "open" : ports(spec);
}

/** Whether ufw filters IPv6 (`IPV6=` in `/etc/default/ufw`); null when the file doesn't say. */
export function parseUfwIpv6(text: string): boolean | null {
  const value = /^IPV6="?([a-z]+)"?/im.exec(text)?.[1]?.toLowerCase();
  return value === "no" ? false : value === "yes" ? true : null;
}

/**
 * True when a `docker ps` ports column publishes host `port`; on a non-loopback address only,
 * unless `anyAddress` is set.
 */
export function publishesPort(ports: string, port: number, anyAddress = false): boolean {
  return ports.split(",").some((mapping) => {
    const match = /^\s*(.*):(\d+)(?:-(\d+))?->/.exec(mapping);
    if (!match) return false;
    const low = Number(match[2]);
    const high = match[3] ? Number(match[3]) : low;
    return port >= low && port <= high && (anyAddress || !isLoopback(match[1] ?? ""));
  });
}

/**
 * True when a `docker ps` ports column publishes host `port` for the exact protocol `proto`
 * (`tcp` or `udp`) on any host address (including loopback, since a `0.0.0.0` binding collides
 * with an existing loopback binding on the same port and protocol).
 */
export function publishesHostPort(ports: string, port: number, proto: "tcp" | "udp"): boolean {
  return ports.split(",").some((mapping) => {
    const match = /^\s*.*:(\d+)(?:-(\d+))?->\d+(?:-\d+)?\/(tcp|udp)\s*$/.exec(mapping);
    if (!match || match[3] !== proto) return false;
    const low = Number(match[1]);
    const high = match[2] ? Number(match[2]) : low;
    return port >= low && port <= high;
  });
}

/** Lines `name:uid:pw|nopw:keys|nokeys` from the users snippet. */
export function parseUsers(text: string): HostFacts["loginUsers"] {
  return linesOf(text).flatMap((line) => {
    const [name, uid, pw, keys] = line.split(":");
    const id = Number.parseInt(uid ?? "", 10);
    if (!name || !Number.isInteger(id)) return [];
    return [{ name, uid: id, password: pw === "pw", keys: keys === "keys" }];
  });
}

/** An app name as the inspection prints it (the app name pattern; anything else is skipped). */
const APP_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/**
 * Lines `<path> absent|link|other` or `<path> dir <owner> <group> <mode> <entries>`: the shared
 * folders and the runners' parent, always listed (absent when not printed), then the apps'
 * folders in `/srv/apps` and `/srv/data` that exist, sorted by path.
 */
export function parseDirs(text: string): DirFact[] {
  const shared: readonly string[] = [...SHARED_DIRS, RUNNERS_DIR];
  const found = new Map<string, DirFact>();
  for (const line of linesOf(text)) {
    const [path, kind, owner, group, mode, entries] = line.split(/\s+/);
    if (!path) continue;
    const parent = path.slice(0, path.lastIndexOf("/"));
    const child =
      (parent === APPS_DIR || parent === DATA_DIR) &&
      APP_NAME_RE.test(path.slice(parent.length + 1));
    if (!shared.includes(path) && !child) continue;
    if (kind === "dir") {
      found.set(path, {
        path,
        kind: "dir",
        owner: owner ?? "",
        group: group ?? "",
        mode: mode ?? "",
        entries: Number.parseInt(entries ?? "0", 10) || 0,
      });
    } else if (kind === "link" || kind === "other" || (kind === "absent" && !child)) {
      found.set(path, { path, kind });
    }
  }
  const children = [...found.keys()].filter((path) => !shared.includes(path)).sort();
  return [
    ...shared.map((path) => found.get(path) ?? { path, kind: "absent" as const }),
    ...children.map((path) => found.get(path) as DirFact),
  ];
}

/**
 * The runtime files section: `<app> <name> file <owner> <group> <mode> <sha256|->`,
 * `<app> <name> link`, `<app> <name> other` or `<app> <name> absent`, for every file of
 * {@link RUNTIME_FILE_NAMES} in each app's folder, then for each service's `<service>.env` found
 * there. A checksum is kept only for the rendered files, never for a file that holds secrets.
 * Sorted by app, each app with every file of {@link RUNTIME_FILE_NAMES}, then its services' env
 * files by name.
 */
export function parseRuntimeFiles(text: string): RuntimeFileFact[] {
  const found = new Map<string, Map<RuntimeFileName, RuntimeFileFact>>();
  const names: readonly string[] = RUNTIME_FILE_NAMES;
  const hashed: readonly string[] = HASHED_RUNTIME_FILES;
  for (const line of linesOf(text)) {
    const [app, name, kind, owner, group, mode, sum] = line.split(/\s+/);
    if (!app || !APP_NAME_RE.test(app) || !name) continue;
    if (!names.includes(name) && !ServiceEnvFileSchema.safeParse(name).success) continue;
    const files = found.get(app) ?? new Map<RuntimeFileName, RuntimeFileFact>();
    found.set(app, files);
    const key = name as RuntimeFileName;
    if (kind === "file") {
      const sha256 =
        hashed.includes(name) && sum !== undefined && /^[0-9a-f]{64}$/.test(sum) ? sum : null;
      files.set(key, {
        app,
        name: key,
        kind: "file",
        owner: owner ?? "",
        group: group ?? "",
        mode: mode ?? "",
        sha256,
      });
    } else if (kind === "link" || kind === "other" || kind === "absent") {
      files.set(key, { app, name: key, kind, sha256: null });
    }
  }
  return [...found.keys()].sort().flatMap((app) => {
    const files = found.get(app) ?? new Map<RuntimeFileName, RuntimeFileFact>();
    const services = [...files.keys()].filter((name) => !names.includes(name)).sort();
    return [
      ...RUNTIME_FILE_NAMES.map(
        (name) => files.get(name) ?? { app, name, kind: "absent" as const, sha256: null },
      ),
      ...services.flatMap((name) => files.get(name) ?? []),
    ];
  });
}

/** The sysctl section: `live <key> <value>` and `file <key> <value>` lines, by key. */
export function parseSysctl(text: string): HostFacts["sysctl"] {
  const sysctl: HostFacts["sysctl"] = { live: {}, file: {} };
  for (const line of linesOf(text)) {
    const [where, key, value] = line.split(/\s+/);
    if ((where !== "live" && where !== "file") || !key || !/^\d+$/.test(value ?? "")) continue;
    sysctl[where][key] = Number(value);
  }
  return sysctl;
}

/**
 * The apps section: `<name> <the record's JSON on one line>` per file in /etc/opscrew/apps,
 * sorted by name. A record that is not valid, or names another app, is null (damaged).
 */
export function parseAppRecords(text: string): HostFacts["apps"] {
  const apps = new Map<string, AppRecord | null>();
  for (const line of linesOf(text)) {
    const space = line.indexOf(" ");
    const name = space < 0 ? line : line.slice(0, space);
    if (!APP_NAME_RE.test(name)) continue;
    let record: AppRecord | null = null;
    try {
      const parsed = AppRecordSchema.safeParse(JSON.parse(line.slice(space + 1)));
      if (parsed.success && parsed.data.app === name) record = parsed.data;
    } catch {
      record = null;
    }
    apps.set(name, record);
  }
  return [...apps.keys()].sort().map((name) => ({ name, record: apps.get(name) ?? null }));
}

/** The `flags` line of /proc/cpuinfo (x86) lists `avx`. */
export function parseAvx(text: string): boolean {
  const flags = /^flags\s*:(.*)$/m.exec(text)?.[1] ?? "";
  return flags.trim().split(/\s+/).includes("avx");
}

/**
 * The running kernel from `uname -r`, `uname -v` and /proc/version_signature (Ubuntu's only), a line
 * each, read as MongoDB reads them at its start (startup_check_rseq.cpp in its source): only a 7.0
 * kernel of Ubuntu's has its `upstream` version taken from the signature, `Ubuntu <kernel>
 * <upstream>`. None when `uname` gave nothing.
 */
export function parseKernel(text: string): { release: string; upstream?: string } | undefined {
  const [release = "", build = "", signature = ""] = text.split("\n").map((line) => line.trim());
  if (release === "") return undefined;
  const upstream =
    release.startsWith("7.0") && build.includes("Ubuntu")
      ? /^Ubuntu \S+ (.+)$/.exec(signature)?.[1]
      : undefined;
  return { release, ...(upstream === undefined ? {} : { upstream }) };
}

/** `apt-config dump` lines: both periodic settings are "1". */
export function parseAptPeriodic(text: string): boolean {
  const lines = linesOf(text);
  const value = (key: string) =>
    lines
      .filter((line) => line.startsWith(`${key} `))
      .map((line) => /"([^"]*)"/.exec(line)?.[1])
      .pop();
  return (
    value("APT::Periodic::Update-Package-Lists") === "1" &&
    value("APT::Periodic::Unattended-Upgrade") === "1"
  );
}

/** Interfaces whose addresses never reach the server from outside (container bridges, VPNs). */
const VIRTUAL_INTERFACE =
  /^(docker\d*|br-|veth|cni|flannel|cali|virbr|lxcbr|lxdbr|tailscale|wg|zt)/;

/** True for a container bridge's or a VPN's interface, whose addresses never come from outside. */
export function isVirtualInterface(name: string): boolean {
  return VIRTUAL_INTERFACE.test(name);
}

/**
 * True for an IPv4 or IPv6 address other machines on the internet can reach: not private,
 * loopback, link-local, shared (100.64.0.0/10) or in 0.0.0.0/8.
 */
export function isPublicAddress(address: string): boolean {
  if (address.includes(":")) {
    const lower = address.toLowerCase();
    return !(
      lower === "::1" ||
      /^f[cd][0-9a-f]{2}:/.test(lower) ||
      /^fe[89ab][0-9a-f]:/.test(lower)
    );
  }
  const [a = 0, b = 0] = address.split(".").map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254)
  );
}

/** `ip -o addr show scope global`: global addresses of real interfaces. */
export function parseAddresses(text: string): HostFacts["addresses"] {
  const found: HostFacts["addresses"] = [];
  for (const line of linesOf(text)) {
    const match = /^\d+:\s+(\S+?)(?:@\S+)?\s+(inet6?)\s+([0-9a-fA-F.:]+)\//.exec(line);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    if (VIRTUAL_INTERFACE.test(match[1])) continue;
    found.push({
      interface: match[1],
      family: match[2] === "inet" ? "ipv4" : "ipv6",
      address: match[3],
      public: isPublicAddress(match[3]),
    });
  }
  return found;
}

interface AddonLine {
  /** Its Compose file is there (`kept`: only its folder, with its data). */
  installed: boolean;
  composeSha256: string | null;
  secretFile: boolean;
  tunnelId: string | null;
}

/**
 * Lines `<addon> absent` or `<addon> installed|kept <sha256 of compose.yaml or -> <secret or data
 * yes|no> <tunnel id or ->`.
 */
export function parseAddons(text: string): Map<string, AddonLine> {
  const addons = new Map<string, AddonLine>();
  for (const line of linesOf(text)) {
    const [name, state, sum, secret, id] = line.split(/\s+/);
    if (!name || (state !== "installed" && state !== "kept")) continue;
    addons.set(name, {
      installed: state === "installed",
      composeSha256: sum && /^[0-9a-f]{64}$/.test(sum) ? sum : null,
      secretFile: secret === "yes",
      tunnelId: id && /^[0-9A-Fa-f-]{8,64}$/.test(id) ? id : null,
    });
  }
  return addons;
}

/**
 * The monitoring section (see `MONITORING_SNIPPET`): `stack` when the stack's folder holds its
 * Compose file, `file <path> <sha256>` for each of its files, `credential` when its password file
 * is there; `alloy <destination>…` when the server has Alloy, `alloyfile <name> <sha256>` for each
 * of its files and `alloypg <host>` for its Postgres data source's host. Lines that are not one of
 * these, a path outside the stack's folder, a bad name or host and an unknown destination are
 * left out.
 */
export function parseMonitoring(text: string): {
  stack: boolean;
  files: Record<string, string>;
  credential: boolean;
  alloy?: {
    destinations: AlloyDestination[];
    files: Record<string, string>;
    postgresHost?: string;
    shared?: boolean;
    sharedVersion?: number;
    apps?: Record<
      string,
      {
        destinations: AlloyDestination[];
        files: Record<string, string>;
        postgresHost?: string;
      }
    >;
  };
} {
  const files: Record<string, string> = {};
  const alloyFiles: Record<string, string> = {};
  const sharedApps: Record<
    string,
    { destinations: AlloyDestination[]; files: Record<string, string>; postgresHost?: string }
  > = {};
  let stack = false;
  let credential = false;
  let destinations: AlloyDestination[] | undefined;
  let postgresHost: string | undefined;
  let sharedVersion: number | undefined;
  const hash = /^[0-9a-f]{64}$/;
  const ensureApp = (app: string) => {
    let entry = sharedApps[app];
    if (entry === undefined) {
      entry = { destinations: [], files: {} };
      sharedApps[app] = entry;
    }
    return entry;
  };
  for (const line of linesOf(text)) {
    const [kind, ...rest] = line.split(/\s+/);
    const [path = "", sum = "", extra = ""] = rest;
    if (kind === "stack") stack = true;
    if (kind === "credential") credential = true;
    if (kind === "file" && StackPathSchema.safeParse(path).success && hash.test(sum)) {
      files[path] = sum;
    }
    if (kind === "alloy") {
      destinations = ALLOY_DESTINATIONS.filter((destination) => rest.includes(destination));
    }
    if (kind === "alloyshared" && /^\d+$/.test(path)) {
      sharedVersion = Number.parseInt(path, 10);
    }
    if (kind === "alloyfile" && AddonFileNameSchema.safeParse(path).success && hash.test(sum)) {
      alloyFiles[path] = sum;
    }
    if (kind === "alloypg" && ServiceNameSchema.safeParse(path).success) postgresHost = path;
    if (kind === "alloyapp" && AppNameSchema.safeParse(path).success) {
      const dests = ALLOY_DESTINATIONS.filter((d) => rest.slice(1).includes(d));
      ensureApp(path).destinations = dests;
    }
    if (
      kind === "alloyappfile" &&
      AppNameSchema.safeParse(path).success &&
      AddonFileNameSchema.safeParse(sum).success &&
      hash.test(extra)
    ) {
      ensureApp(path).files[sum] = extra;
    }
    if (
      kind === "alloyapppg" &&
      AppNameSchema.safeParse(path).success &&
      ServiceNameSchema.safeParse(sum).success
    ) {
      ensureApp(path).postgresHost = sum;
    }
  }
  const hasShared = sharedVersion !== undefined;
  const unionDestinations = hasShared
    ? ALLOY_DESTINATIONS.filter((d) =>
        Object.values(sharedApps).some((entry) => entry.destinations.includes(d)),
      )
    : destinations;
  return {
    stack,
    files,
    credential,
    ...(unionDestinations === undefined
      ? {}
      : {
          alloy: {
            destinations: unionDestinations,
            files: alloyFiles,
            ...(postgresHost === undefined ? {} : { postgresHost }),
            ...(hasShared ? { shared: true, sharedVersion, apps: sharedApps } : {}),
          },
        }),
  };
}

/**
 * The runners section: `<app> <yes|no> <systemctl is-active> <version|-> <label|-> <url|->
 * <unit sha256|->` for each app's runner (see `RUNNERS_SNIPPET`).
 */
export function parseRunners(text: string): RunnerFact[] {
  return linesOf(text).flatMap((line) => {
    const [app, registered, state, version, label, url, unit] = line.split(/\s+/);
    if (!app || !registered) return [];
    return [
      {
        app,
        registered: registered === "yes",
        active: state === "active",
        unitCurrent: unit === sha256Hex(runnerUnitText(app)),
        version: version && /^\d+\.\d+\.\d+$/.test(version) ? version : null,
        label: label && /^opscrew-[a-z0-9-]+$/.test(label) ? label : null,
        repositoryUrl:
          url && /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(url) ? url : null,
      },
    ];
  });
}

/**
 * The previews section (see `PREVIEWS_SNIPPET`): `recipe <app>`, then for that app `file <app>
 * <path> <sha256>`, `values <app>`, `cron <app> <line>` and `preview <app> <n>` lines. Lines of an
 * app without its `recipe` line, and odd paths or numbers, are ignored.
 */
export function parsePreviews(text: string): HostFacts["previews"] {
  const recipes = new Map<string, HostFacts["previews"][number]>();
  for (const line of linesOf(text)) {
    const [kind = "", app = "", first = "", second = ""] = line.split(" ");
    if (kind === "recipe" && AppNameSchema.safeParse(app).success) {
      recipes.set(app, { app, files: {}, values: false, tls: false, cron: [], numbers: [] });
    }
    const recipe = recipes.get(app);
    if (recipe === undefined) continue;
    if (
      kind === "file" &&
      RecipePathSchema.safeParse(first).success &&
      /^[0-9a-f]{64}$/.test(second)
    ) {
      recipe.files[first] = second;
    }
    if (kind === "values") recipe.values = true;
    if (kind === "tls") recipe.tls = true;
    if (kind === "cron") recipe.cron.push(line.slice(`cron ${app} `.length));
    if (kind === "preview" && /^[1-9][0-9]{0,5}$/.test(first)) recipe.numbers.push(Number(first));
  }
  return [...recipes.values()]
    .map((recipe) => ({ ...recipe, numbers: [...recipe.numbers].sort((a, b) => a - b) }))
    .sort((a, b) => a.app.localeCompare(b.app));
}

/**
 * The drills section (see `DRILLS_SNIPPET`): `cron <app> <line>`, `recipe <app>`, `file <app>
 * <path> <sha256>`, `values <app> <mode> <sha256>` and `left <app>` lines, by app, in order. Odd
 * names, paths, modes and hashes, and other lines, are ignored.
 */
export function parseDrills(text: string): HostFacts["drills"] {
  const apps = new Map<string, HostFacts["drills"][number]>();
  const entry = (app: string) => {
    const found = apps.get(app) ?? {
      app,
      recipe: false,
      files: {},
      values: null,
      cron: [],
      left: false,
    };
    apps.set(app, found);
    return found;
  };
  const hash = /^[0-9a-f]{64}$/;
  for (const line of linesOf(text)) {
    const [kind = "", app = "", first = "", second = ""] = line.split(" ");
    if (!AppNameSchema.safeParse(app).success) continue;
    if (kind === "cron") entry(app).cron.push(line.slice(`cron ${app} `.length));
    if (kind === "recipe") entry(app).recipe = true;
    if (kind === "file" && RecipePathSchema.safeParse(first).success && hash.test(second)) {
      entry(app).files[first] = second;
    }
    if (kind === "values" && /^[0-7]{3,4}$/.test(first) && hash.test(second)) {
      entry(app).values = { mode: first, sha256: second };
    }
    if (kind === "left") entry(app).left = true;
  }
  return [...apps.values()].sort((a, b) => a.app.localeCompare(b.app));
}

/** The app names of a section with one per line (such as `snapshot-schedules`), each once, in order. */
export function parseAppNames(text: string): string[] {
  const apps = linesOf(text).filter((app) => AppNameSchema.safeParse(app).success);
  return [...new Set(apps)].sort();
}

/** The `game-data` section's `<app> <name>` lines (see `GameDataEntrySchema`), the valid ones. */
export function parseGameData(text: string): HostFacts["gameData"] {
  return linesOf(text).flatMap((line) => {
    const [app, name, ...rest] = line.split(" ");
    const parsed = GameDataEntrySchema.safeParse({ app, name });
    return rest.length === 0 && parsed.success ? [parsed.data] : [];
  });
}

/**
 * The apps' bare-metal LinuxGSM game servers from the `linuxgsm` section (`<app> unit`,
 * `<app> home`, `<app> env`, `<app> journal` and `<app> steam` lines), by app name.
 */
export function parseLinuxGsmInstalls(
  text: string,
): { app: string; unit: boolean; home: boolean; env?: true; journal?: true; steam?: true }[] {
  type Install = ReturnType<typeof parseLinuxGsmInstalls>[number];
  const found = new Map<string, Install>();
  for (const line of linesOf(text)) {
    const [app = "", what, ...rest] = line.split(" ");
    if (
      rest.length > 0 ||
      !(
        what === "unit" ||
        what === "home" ||
        what === "env" ||
        what === "journal" ||
        what === "steam"
      )
    )
      continue;
    if (!AppNameSchema.safeParse(app).success) continue;
    const item = found.get(app) ?? { app, unit: false, home: false };
    item[what] = true;
    found.set(app, item);
  }
  return [...found.values()].sort((a, b) => a.app.localeCompare(b.app));
}

/** The game users (`user gamesrv-…` lines) of the `linuxgsm` section, sorted. */
export function parseLinuxGsmUsers(text: string): string[] {
  const users = linesOf(text).flatMap((line) => {
    const match = /^user (gamesrv-[a-z0-9][a-z0-9-]{0,23})$/.exec(line);
    return match?.[1] === undefined ? [] : [match[1]];
  });
  return [...new Set(users)].sort();
}

/** The filter table of `iptables-save` (or `ip6tables-save`) output: its chain and rule lines. */
function filterTable(save: string): string[] {
  const lines: string[] = [];
  let inFilter = false;
  for (const line of linesOf(save)) {
    if (line.startsWith("*")) inFilter = line === "*filter";
    else if (line === "COMMIT") inFilter = false;
    else if (inFilter) lines.push(line);
  }
  return lines;
}

/**
 * OpsCrew's chain (`OPSCREW-WEB`) from `iptables-save` output: the networks that pass
 * (`-s <net> -j RETURN`, as {@link canonicalIpv4Cidr} gives them), whether the last rule drops
 * the rest, and how many other rules it has; null when the chain does not exist.
 */
export function parseWebFilterChain(save: string): WebFilterRules["chain"] {
  const lines = filterTable(save);
  if (!lines.some((line) => line.startsWith(":OPSCREW-WEB "))) return null;
  const rules = lines.filter((line) => line.startsWith("-A OPSCREW-WEB "));
  const sources: string[] = [];
  let other = 0;
  rules.forEach((line, index) => {
    const pass = /^-A OPSCREW-WEB -s (\S+) -j RETURN$/.exec(line);
    const network = pass?.[1] ? canonicalIpv4Cidr(pass[1]) : null;
    if (network !== null) sources.push(network);
    else if (!(index === rules.length - 1 && line === "-A OPSCREW-WEB -j DROP")) other += 1;
  });
  return { sources, dropsRest: rules.at(-1) === "-A OPSCREW-WEB -j DROP", other };
}

/** The connections the web filter guards, as `<proto>/<port>`. */
export const WEB_FILTER_PORTS = ["tcp/80", "tcp/443", "udp/443"] as const;

/** A `DOCKER-USER` rule that sends new connections to a published port to OpsCrew's chain. */
function webFilterJump(line: string): string | null {
  if (!line.startsWith("-A DOCKER-USER ") || !/ -j OPSCREW-WEB$/.test(line)) return null;
  const proto = / -p (tcp|udp)\b/.exec(line)?.[1];
  const port = / --ctorigdstport (\d{1,5})\b/.exec(line)?.[1];
  if (!/ --ctstate DNAT\b/.test(line) || !/ --ctdir ORIGINAL\b/.test(line)) return null;
  return proto && port ? `${proto}/${port}` : null;
}

/**
 * `DOCKER-USER` from `iptables-save` output: whether it exists, the `<proto>/<port>` of OpsCrew's
 * jumps that come before any other rule, and how many of OpsCrew's jumps it has.
 */
export function parseDockerUserChain(save: string): WebFilterRules["dockerUser"] {
  const lines = filterTable(save);
  if (!lines.some((line) => line.startsWith(":DOCKER-USER "))) {
    return { exists: false, leading: [], jumps: 0 };
  }
  const rules = lines.filter((line) => line.startsWith("-A DOCKER-USER "));
  const leading: string[] = [];
  for (const line of rules) {
    const jump = webFilterJump(line);
    if (jump === null) break;
    leading.push(jump);
  }
  return {
    exists: true,
    leading,
    jumps: rules.filter((line) => line.endsWith(" -j OPSCREW-WEB")).length,
  };
}

/** The IPv4 or IPv6 `address` is in `network` (a source as {@link canonicalSshSource} gives it). */
export function networkHolds(network: string, address: string): boolean {
  const [base = "", prefixText] = network.split("/");
  const v6 = base.includes(":");
  if (v6 !== address.includes(":")) return false;
  const bits = v6 ? 128 : 32;
  const value = (text: string) => {
    if (v6) return ipv6Value(text);
    const v4 = ipv4Value(text);
    return v4 === null ? null : BigInt(v4);
  };
  const want = value(base);
  const have = value(address);
  if (want === null || have === null) return false;
  const shift = BigInt(bits - (prefixText === undefined ? bits : Number(prefixText)));
  return have >> shift === want >> shift;
}

/**
 * The ports `iptables -S OPSCREW-<if>` lines filter, each with the sources accepted before its
 * drop, by port. A port without a drop, or that accepts every source, is not filtered and is left
 * out.
 */
export function parseNetworkFilterRules(
  lines: readonly string[],
  requiredInInterface?: string,
): NetworkFilterRule[] {
  const ports = new Map<number, { sources: string[]; dropped: boolean; open: boolean }>();
  const ifaceRe =
    requiredInInterface === undefined
      ? undefined
      : new RegExp(`\\s-i ${requiredInInterface.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`);
  for (const line of lines) {
    if (!line.startsWith("-A ") || !/\s--ctstate NEW(?:\s|$)/.test(line)) continue;
    const port = /\s--ctorigdstport (\d{1,5})(?:\s|$)/.exec(line)?.[1];
    const target = /\s-j (ACCEPT|DROP)$/.exec(line)?.[1];
    if (port === undefined || target === undefined) continue;
    const entry = ports.get(Number(port)) ?? { sources: [], dropped: false, open: false };
    const source = /\s-s (\S+)/.exec(line)?.[1];
    if (!entry.dropped) {
      if (target === "DROP" && source === undefined) entry.dropped = true;
      else if (target === "ACCEPT" && source === undefined) entry.open = true;
      else if (target === "ACCEPT" && source !== undefined) {
        if (ifaceRe !== undefined && !ifaceRe.test(line)) {
          // An ACCEPT without `-i <iface>` on tailscale0 allows spoofed sources on other interfaces.
          entry.open = true;
        } else {
          entry.sources.push(source.replace(/\/32$/, ""));
        }
      }
    }
    ports.set(Number(port), entry);
  }
  return [...ports]
    .filter(([, entry]) => entry.dropped && !entry.open)
    .sort(([a], [b]) => a - b)
    .map(([port, entry]) => ({ port, sources: [...new Set(entry.sources)].sort() }));
}

/** `/proc/device-tree/model` without its NUL: the board's name, null when there is none. */
export function parseBoard(section: Section): string | null {
  const model = section.exit === 0 ? section.text.replace(/\0/g, "").trim() : "";
  return model !== "" && model.length <= 200 && /^[\x20-\x7e]+$/.test(model) ? model : null;
}

/**
 * The storage section: `srv <source>` and `docker <source>` (`findmnt -n -o SOURCE -T`), then
 * `type <disk> <type>` for each `mmcblk` disk (`/sys/block/<disk>/device/type`: `SD` or `MMC`).
 */
export function parseStorage(text: string): NonNullable<HostFacts["storage"]> {
  const sources = new Map<string, string>();
  const types = new Map<string, string>();
  for (const line of linesOf(text)) {
    const source = /^(srv|docker) (\S.*)$/.exec(line);
    if (source?.[1] && source[2]) sources.set(source[1], source[2]);
    const type = /^type (mmcblk\d+) (\S+)$/.exec(line);
    if (type?.[1] && type[2]) types.set(type[1], type[2]);
  }
  const device = (source: string | undefined): StorageDevice | null => {
    if (source === undefined) return null;
    // A btrfs subvolume is printed after the device: `/dev/sda2[/@]`.
    const bare = source.replace(/\[.*\]$/, "");
    const name = bare.replace(/^\/dev\//, "");
    const mmc = /^(mmcblk\d+)(?:p\d+)?$/.exec(name)?.[1];
    if (mmc !== undefined) {
      const type = types.get(mmc);
      const kind = type === "SD" ? "sd" : type === "MMC" ? "mmc" : "mmc-unknown";
      return { source: bare, disk: mmc, kind };
    }
    const disk =
      /^(nvme\d+n\d+)(?:p\d+)?$/.exec(name)?.[1] ??
      /^((?:sd|vd|xvd|hd)[a-z]+)\d*$/.exec(name)?.[1] ??
      name;
    return { source: bare, disk, kind: "other" };
  };
  return { srv: device(sources.get("srv")), docker: device(sources.get("docker")) };
}

const UNDER_VOLTAGE = /Undervoltage detected/i;
const VOLTAGE_NORMAL = /Voltage normali[sz]ed/i;

/**
 * The power section: `vcgencmd throttled=0x<hex>` (bit 0: under-voltage now; bit 16: since boot),
 * or `kernel-log` and this boot's kernel lines about the voltage (under-voltage since boot when
 * any says so, now when the last one does). Null when neither could be read.
 */
export function parsePower(text: string): NonNullable<HostFacts["power"]> | null {
  const [first = "", ...rest] = linesOf(text);
  const throttled = /^vcgencmd throttled=0x([0-9a-fA-F]{1,8})$/.exec(first)?.[1];
  if (throttled !== undefined) {
    const bits = Number.parseInt(throttled, 16);
    return {
      underVoltageNow: (bits & 0x1) !== 0,
      underVoltageSinceBoot: (bits & 0x10000) !== 0,
      source: "vcgencmd",
    };
  }
  if (first !== "kernel-log") return null;
  const lines = rest.filter((line) => UNDER_VOLTAGE.test(line) || VOLTAGE_NORMAL.test(line));
  return {
    underVoltageNow: UNDER_VOLTAGE.test(lines.at(-1) ?? ""),
    underVoltageSinceBoot: lines.some((line) => UNDER_VOLTAGE.test(line)),
    source: "kernel-log",
  };
}

/** The most inspection reads of the updater's config and state files. */
export const DNS_UPDATER_READ_BYTES = 4096;

function jsonOrNull(text: string | undefined): unknown {
  if (text === undefined || Buffer.byteLength(text, "utf8") > DNS_UPDATER_READ_BYTES) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** `<mode> <owner>` as `stat -c '%a %U'` prints them, or none. */
function fileMode(text: string | undefined): { mode: string; owner: string } | null {
  const match = /^([0-7]{3,4}) (\S+)$/.exec(text ?? "");
  return match?.[1] && match[2] ? { mode: match[1], owner: match[2] } : null;
}

/**
 * The address updaters' section, by app: `config <app> <json>`, `file <app> <mode> <owner>` (the
 * config file's), `token <app> <mode> <owner> <sha256>` (or `token <app> absent`), `timer <app>
 * <is-enabled> <is-active>` and `state <app> <json>`. An app is listed when its config file is
 * there.
 */
export function parseDnsUpdaters(text: string): DnsUpdaterFact[] {
  const lines = new Map<string, Map<string, string>>();
  for (const line of linesOf(text)) {
    const match = /^(config|file|token|timer|state) ([a-z0-9][a-z0-9-]{0,40})(?: (.*))?$/.exec(
      line,
    );
    if (!match?.[1] || !match[2]) continue;
    const app = lines.get(match[2]) ?? new Map<string, string>();
    app.set(match[1], match[3] ?? "");
    lines.set(match[2], app);
  }
  return [...lines]
    .filter(([, values]) => values.has("config"))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([app, values]) => {
      const [mode = "", owner = "", sha256 = ""] = (values.get("token") ?? "").split(" ");
      const present = /^[0-7]{3,4}$/.test(mode) && owner !== "" && /^[0-9a-f]{64}$/.test(sha256);
      const [enabled, active] = (values.get("timer") ?? "").split(" ");
      const config = DnsUpdaterConfigSchema.safeParse(jsonOrNull(values.get("config")));
      return {
        app,
        config: config.success ? config.data : null,
        configFile: fileMode(values.get("file")) ?? { mode: "", owner: "" },
        token: present
          ? { present, mode, owner, sha256 }
          : { present: false, mode: "", owner: "", sha256: null },
        timer: { enabled: enabled === "enabled", active: active === "active" },
        state: jsonOrNull(values.get("state")) ?? null,
      };
    });
}

/**
 * The updater's shared files: `script|service|timer <mode> <owner> <sha256>`, `dir <mode> <owner>`
 * and `version <n>` (the script's line 2), each line only when there is such a file.
 */
export function parseDnsUpdaterFiles(text: string): DnsUpdaterFiles {
  const values = new Map<string, string>();
  for (const line of linesOf(text)) {
    const match = /^(script|service|timer|dir|version) (.*)$/.exec(line);
    if (match?.[1] && match[2] !== undefined) values.set(match[1], match[2]);
  }
  const hashed = (name: string) => {
    const match = /^(\S+ \S+) ([0-9a-f]{64})$/.exec(values.get(name) ?? "");
    const mode = fileMode(match?.[1]);
    return mode !== null && match?.[2] ? { ...mode, sha256: match[2] } : null;
  };
  const version = /^[1-9][0-9]{0,8}$/.test(values.get("version") ?? "")
    ? Number(values.get("version"))
    : null;
  return {
    version,
    script: hashed("script"),
    service: hashed("service"),
    timer: hashed("timer"),
    dir: fileMode(values.get("dir")),
  };
}

/** `data-volume.inspect`'s `key=value` lines; a value missing or not a whole number is null. */
export function parseDataVolume(text: string): DataVolumeFacts {
  const values = new Map<string, string>();
  for (const line of linesOf(text)) {
    const at = line.indexOf("=");
    const key = line.slice(0, at);
    if (at > 0 && !values.has(key)) values.set(key, line.slice(at + 1));
  }
  const bytes = (key: string) => {
    const value = values.get(key);
    return value !== undefined && /^\d{1,16}$/.test(value) ? Number(value) : null;
  };
  return {
    mounted: values.get("mounted") === "yes",
    marker: values.get("marker") ?? null,
    sizeBytes: bytes("size"),
    usedBytes: bytes("used"),
    diskBytes: bytes("disk"),
    filesystemBytes: bytes("filesystem"),
  };
}

/**
 * `storage.inspect`'s `key=value` lines: the record's app (null when empty), the SFTP user and the
 * edge's folder, `group=<gid> existing|free`, `deploy=<uid>:<gid>`, and one `allowusers=` or
 * `allowgroups=` line per sshd pattern. `planStorage` validates the ids.
 */
export function parseStorageServer(text: string): StorageFacts {
  const values = new Map<string, string>();
  const allowUsers: string[] = [];
  const allowGroups: string[] = [];
  for (const line of linesOf(text)) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at);
    const words = line
      .slice(at + 1)
      .split(/\s+/)
      .filter(Boolean);
    if (key === "allowusers") allowUsers.push(...words);
    else if (key === "allowgroups") allowGroups.push(...words);
    else if (!values.has(key)) values.set(key, line.slice(at + 1));
  }
  const group = /^(\d{1,5}) (existing|free)$/.exec(values.get("group") ?? "");
  const deploy = /^(\d{1,10}):(\d{1,10})$/.exec(values.get("deploy") ?? "");
  return {
    owner: values.get("owner") || null,
    user: values.get("user") === "true",
    edge: values.get("edge") === "true",
    group: group === null ? null : { gid: Number(group[1]), exists: group[2] === "existing" },
    deploy: deploy === null ? null : { uid: Number(deploy[1]), gid: Number(deploy[2]) },
    allowUsers,
    allowGroups,
  };
}
