// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * What says whether a server needs tuning (feature 106, FR-10612): the kernel's counters of lost
 * work, read twice some seconds apart, and the limits that are nearly reached, for the server and
 * for each container. A container has a network of its own, so its counters are its own too. It
 * changes nothing.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { APPS_DIR } from "./constants";
import { type HostPrivilege, readAsRoot, readFailure } from "./privilege";
import { buildScript } from "./shell";

/** How long the counters are watched. */
export const TUNING_LOOK_SECONDS = 10;

/** What the kernel counted in one network during the look. */
export interface NetworkCounts {
  /** UDP packets dropped because the program's receive buffer was full. */
  udpReceive: number;
  /** UDP packets not sent because the program's send buffer was full. */
  udpSend: number;
  /** Connections refused because the queue of a program that accepts them was full. */
  listenOverflows: number;
  /** TCP segments sent, and how many of them were sent again. */
  sent: number;
  resent: number;
}

/** A network's own kernel settings, and the longest queue a program there asked for. */
export interface NetworkLimits {
  somaxconn: number;
  synBacklog: number;
  /** The ports for outgoing connections, and how many of them are in use. */
  ports: { low: number; high: number; used: number };
  /** None when it could not be read. */
  longestQueue?: number;
}

export interface TuningLookContainer {
  /** Its Compose project, which is the app's name for an app of OpsCrew's. */
  project?: string;
  service?: string;
  image: string;
  /** Its memory limit in bytes; 0 without one. */
  memoryBytes: number;
  /** Absent for one that uses the server's network, or another container's. */
  counts?: NetworkCounts;
  limits?: NetworkLimits;
  /** The process nearest to its limit of open files. */
  files?: { used: number; limit: number };
  /** Of a Redis or Valkey: its process takes transparent huge pages; absent when it can't be read. */
  hugePages?: boolean;
}

/** What the look found ({@link lookForTuning}). */
export interface TuningLook {
  /** `systemd-detect-virt`'s word: `none` on bare metal. */
  virtualization: string;
  /** The share of the memory free for programs, 0 to 1. */
  memoryFree: number;
  /** Memory pages the server moved to or from swap during the look. */
  swappedPages: number;
  /** Swap is compressed memory (zram, or zswap before the disk). */
  compressedSwap: boolean;
  /** Packets dropped during the look because the queue before the CPU was full. */
  packetsDropped: number;
  conntrack?: { used: number; max: number };
  /** The kernel has BBR. */
  bbr: boolean;
  /** The apps OpsCrew set up here, by name. */
  apps: string[];
  /** Databases that run on the server itself, outside every container. */
  outside: ("postgres" | "mongodb")[];
  /** The server's own network. */
  host: { counts: NetworkCounts; limits?: NetworkLimits };
  containers: TuningLookContainer[];
}

const FORMAT = [
  '{"id":{{json .Id}}',
  '"pid":{{.State.Pid}}',
  '"project":{{json (index .Config.Labels "com.docker.compose.project")}}',
  '"service":{{json (index .Config.Labels "com.docker.compose.service")}}',
  '"image":{{json .Config.Image}}',
  '"memory":{{.HostConfig.Memory}}}',
].join(",");

/** The look's script: it reads, and writes nothing. */
export function tuningLookScript(seconds: number = TUNING_LOOK_SECONDS): string {
  return buildScript(
    "tuning.look",
    { FORMAT, APPS: APPS_DIR, SECONDS_BETWEEN: seconds },
    `space() { readlink "/proc/$1/ns/$2" 2>/dev/null; }
# Those of the files that are there: some awks stop at one that isn't.
there() { for file; do if [ -r "$file" ]; then printf '%s ' "$file"; fi; done; }
# One network's counters since it began. /proc/net pairs a line of names with one of figures.
counts() {
  awk '
    $1 in names { n = split(names[$1], name, " "); for (i = 2; i <= n; i++) value[$1 name[i]] = $i; next }
    { names[$1] = $0 }
    function of(key) { return (key in value) ? value[key] : 0 }
    function six(key,   pair) { return split(names[key], pair, " ") == 2 ? pair[2] : 0 }
    END {
      print of("Udp:RcvbufErrors"), six("Udp6RcvbufErrors"), of("Udp:SndbufErrors"), six("Udp6SndbufErrors"), of("TcpExt:ListenOverflows"), of("Tcp:OutSegs"), of("Tcp:RetransSegs")
    }' $(there "/proc/$1/net/snmp" "/proc/$1/net/netstat" "/proc/$1/net/snmp6") </dev/null
}
reading() {
  for network in host:1 $networks; do echo "counts $1 \${network%%:*} $(counts "\${network#*:}")"; done
  echo "softnet $1 $(awk '{ printf "%s ", $2 }' /proc/net/softnet_stat 2>/dev/null)"
  echo "memory $1 $(awk 'BEGIN { total = free = in_ = out = 0 }
    $1 == "MemTotal:" { total = $2 } $1 == "MemAvailable:" { free = $2 } $1 == "pswpin" { in_ = $2 } $1 == "pswpout" { out = $2 }
    END { print total, free, in_, out }' /proc/meminfo /proc/vmstat 2>/dev/null)"
}
# The settings of a network, the ports its outgoing connections use, and its longest queue.
limits() {
  set -- "$1" "$2" $(nsenter -t "$2" -n cat /proc/sys/net/core/somaxconn /proc/sys/net/ipv4/tcp_max_syn_backlog /proc/sys/net/ipv4/ip_local_port_range 2>/dev/null)
  [ "$#" = 6 ] || return 0
  used=$(awk -v low="$5" -v high="$6" '
    function hex(text,   i, n) { n = 0; for (i = 1; i <= length(text); i++) n = n * 16 + index("0123456789ABCDEF", substr(text, i, 1)) - 1; return n }
    $1 ~ /^[0-9]+:$/ && $4 != "0A" && $3 !~ /:0000$/ {
      split($2, at, ":"); port = hex(at[2])
      if (port >= low + 0 && port <= high + 0 && !(port in seen)) { seen[port] = 1; count++ }
    }
    END { print count + 0 }' $(there "/proc/$2/net/tcp" "/proc/$2/net/tcp6") </dev/null)
  queue=$(nsenter -t "$2" -n ss -Hltn 2>/dev/null | awk '$3 + 0 > most { most = $3 + 0 } END { print most + 0 }')
  echo "limits $1 $3 $4 $5 $6 \${used:-0} \${queue:-0}"
}
# The process of a container that is nearest to its limit of open files, and whether a Redis or
# Valkey among them takes huge pages: current versions turn them off for themselves.
files() {
  nearest=''; most=-1
  for pid in $(docker top "$1" -eo pid 2>/dev/null | sed 1d | head -n 300); do
    case "$(cat "/proc/$pid/comm" 2>/dev/null)" in redis-server | valkey-server)
      awk -v id="$1" '$1 == "THP_enabled:" { print "thp", id, $2 }' "/proc/$pid/status" 2>/dev/null ;;
    esac
    limit=$(awk '/^Max open files/ { print $4 }' "/proc/$pid/limits" 2>/dev/null)
    case "$limit" in '' | 0 | *[!0-9]*) continue ;; esac
    open=$(ls "/proc/$pid/fd" 2>/dev/null | wc -l)
    share=$((open * 1000 / limit))
    if [ "$share" -gt "$most" ]; then most=$share; nearest="$((open)) $limit"; fi
  done
  if [ -n "$nearest" ]; then echo "files $1 $nearest"; fi
}
ids=$(docker ps -q --no-trunc 2>/dev/null)
found=''
if [ -n "$ids" ]; then found=$(docker inspect --format "$FORMAT" $ids 2>/dev/null); fi
printf '%s\\n' "$found" | sed -n 's/^{/container {/p'
containers=$(printf '%s\\n' "$found" | sed -n 's/^{"id":"\\([0-9a-f]*\\)","pid":\\([0-9]*\\),.*/\\1:\\2/p')
networks=''
seen=" $(space 1 net) "
for container in $containers; do
  own=$(space "\${container#*:}" net)
  case "$seen" in *" $own "*) continue ;; esac
  [ -n "$own" ] || continue
  seen="$seen$own "
  networks="$networks $container"
done
reading first
sleep "$SECONDS_BETWEEN"
reading last
for network in host:1 $networks; do limits "\${network%%:*}" "\${network#*:}"; done
for container in $containers; do files "\${container%%:*}"; done
for file in $(grep -lxE 'postgres|postmaster|mongod' /proc/[0-9]*/comm 2>/dev/null); do
  pid=\${file%/comm}; pid=\${pid##*/}
  if [ "$(space "$pid" pid)" = "$(space 1 pid)" ]; then echo "outside $(cat "$file" 2>/dev/null)"; fi
done | sort -u
for folder in "$APPS"/*/; do
  if [ -d "$folder" ] && [ ! -L "\${folder%/}" ]; then echo "app $(basename "$folder")"; fi
done
echo "virtualization $(systemd-detect-virt 2>/dev/null)"
echo "conntrack $(cat /proc/sys/net/netfilter/nf_conntrack_count /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null | tr '\\n' ' ')"
if grep -q '^/dev/zram' /proc/swaps 2>/dev/null || [ "$(cat /sys/module/zswap/parameters/enabled 2>/dev/null)" = Y ]; then echo compressed; fi
if grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null || modprobe -n tcp_bbr >/dev/null 2>&1; then echo bbr; fi
echo done`,
    { tolerant: true },
  );
}

interface Container {
  id: string;
  fact: TuningLookContainer;
}

function containerOf(json: string): Container[] {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return [];
  }
  if (typeof value !== "object" || value === null) return [];
  const { id, project, service, image, memory } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof image !== "string") return [];
  return [
    {
      id,
      fact: {
        ...(typeof project === "string" && project !== "" ? { project } : {}),
        ...(typeof service === "string" && service !== "" ? { service } : {}),
        image,
        memoryBytes: typeof memory === "number" && memory > 0 ? memory : 0,
      },
    },
  ];
}

/** Whole numbers only; undefined when one isn't. */
function numbers(words: readonly string[], radix = 10): number[] | undefined {
  const found = words.map((word) =>
    (radix === 16 ? /^[0-9a-f]+$/i : /^\d+$/).test(word) ? Number.parseInt(word, radix) : -1,
  );
  return found.includes(-1) ? undefined : found;
}

/** How much each figure grew; none for one that was read once, or began again. */
function growth(first: readonly number[] | undefined, last: readonly number[] | undefined) {
  if (first === undefined || last === undefined) return undefined;
  return (at: number) => Math.max(0, (last[at] ?? 0) - (first[at] ?? 0));
}

/** Reads {@link tuningLookScript}'s output; none when it did not end. */
export function parseTuningLook(text: string): TuningLook | undefined {
  const lines = text.split("\n").map((line) => line.trim());
  if (!lines.includes("done")) return undefined;
  /** The lines that begin with `words`, without them. */
  const after = (words: string): string[] =>
    lines.flatMap((line) =>
      line === words ? [""] : line.startsWith(`${words} `) ? [line.slice(words.length + 1)] : [],
    );
  const figures = (words: string, radix?: number): number[] | undefined => {
    const [line] = after(words);
    return line === undefined || line.trim() === ""
      ? undefined
      : numbers(line.trim().split(/\s+/), radix);
  };
  const grew = (words: (phase: string) => string, radix?: number) =>
    growth(figures(words("first"), radix), figures(words("last"), radix));

  const counts = (id: string): NetworkCounts | undefined => {
    const by = grew((phase) => `counts ${phase} ${id}`);
    if (by === undefined) return undefined;
    return {
      udpReceive: by(0) + by(1),
      udpSend: by(2) + by(3),
      listenOverflows: by(4),
      sent: by(5),
      resent: by(6),
    };
  };
  const limits = (id: string): NetworkLimits | undefined => {
    const [somaxconn, synBacklog, low, high, used, queue] = figures(`limits ${id}`) ?? [];
    if (
      somaxconn === undefined ||
      synBacklog === undefined ||
      low === undefined ||
      high === undefined ||
      used === undefined
    ) {
      return undefined;
    }
    return {
      somaxconn,
      synBacklog,
      ports: { low, high, used },
      ...(queue === undefined || queue === 0 ? {} : { longestQueue: queue }),
    };
  };
  const own = (id: string) => {
    const [counted, limited] = [counts(id), limits(id)];
    return {
      ...(counted === undefined ? {} : { counts: counted }),
      ...(limited === undefined ? {} : { limits: limited }),
    };
  };

  const host = own("host");
  const [total = 0, free = 0] = figures("memory last") ?? [];
  const memory = grew((phase) => `memory ${phase}`);
  const softnet = grew((phase) => `softnet ${phase}`, 16);
  const cpus = figures("softnet last", 16)?.length ?? 0;
  const [used, max] = figures("conntrack") ?? [];
  const outside = after("outside").map((name) =>
    name === "mongod" ? ("mongodb" as const) : ("postgres" as const),
  );
  return {
    virtualization: after("virtualization")[0]?.trim() || "unknown",
    memoryFree: total === 0 ? 0 : free / total,
    swappedPages: memory === undefined ? 0 : memory(2) + memory(3),
    compressedSwap: lines.includes("compressed"),
    packetsDropped:
      softnet === undefined
        ? 0
        : Array.from({ length: cpus }, (_, cpu) => softnet(cpu)).reduce((sum, n) => sum + n, 0),
    ...(used === undefined || max === undefined || max === 0 ? {} : { conntrack: { used, max } }),
    bbr: lines.includes("bbr"),
    apps: after("app").filter((name) => /^[a-z0-9][a-z0-9-]*$/.test(name)),
    outside: [...new Set(outside)],
    host: {
      counts: host.counts ?? {
        udpReceive: 0,
        udpSend: 0,
        listenOverflows: 0,
        sent: 0,
        resent: 0,
      },
      ...(host.limits === undefined ? {} : { limits: host.limits }),
    },
    containers: after("container").flatMap((json) =>
      containerOf(json).map(({ id, fact }): TuningLookContainer => {
        const [open, limit] = figures(`files ${id}`) ?? [];
        const huge = after(`thp ${id}`);
        return {
          ...fact,
          ...own(id),
          ...(open === undefined || limit === undefined || limit === 0
            ? {}
            : { files: { used: open, limit } }),
          ...(huge.length === 0 ? {} : { hugePages: huge.includes("1") }),
        };
      }),
    ),
  };
}

/** Watches the server for {@link TUNING_LOOK_SECONDS} as root, and changes nothing. */
export async function lookForTuning(
  remote: RemoteExec,
  privilege: HostPrivilege,
  rootImage?: string,
): Promise<TuningLook> {
  const failed = "OpsCrew could not read the server's kernel counters.";
  const result = await readAsRoot(remote, privilege, rootImage, tuningLookScript(), failed);
  const look = parseTuningLook(result.stdout);
  if (result.exitCode === 0 && look !== undefined) return look;
  throw readFailure(result, failed, "Check that the server is reachable over SSH, then try again.");
}
