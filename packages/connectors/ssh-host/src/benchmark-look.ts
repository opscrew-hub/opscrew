/**
 * What `opscrew benchmark` reads before it proposes anything (feature 106, FR-10601): one fixed
 * script that changes nothing on the server. It reads the hardware, the memory and the disk, how
 * busy the server is, the kernel's counters of lost work, the running containers' images, limits
 * and health, and what an earlier benchmark left.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR, DATA_DIR } from "./constants";
import { splitSections } from "./parse";
import { asLogin, buildScript } from "./shell";

/** Where a benchmark's own folders are: `<this>/<run id>`. It exists only while there is one. */
export const BENCHMARK_DIR = "/var/lib/opscrew-benchmark";

/**
 * Where a run's log is, `<this>/<run id>/log`: in memory, so a restart clears it. The report of a
 * run that ended waits there until it is fetched, for a day at most.
 */
export const BENCHMARK_REPORTS_DIR = "/run/opscrew-benchmark";

/**
 * The ids of the last {@link BENCHMARK_IDS_KEPT} runs that began, one on each line, so that none
 * starts twice, also after its report is gone. It is the one thing of a benchmark that stays: in
 * memory, only for root, until the server restarts.
 */
export const BENCHMARK_IDS_FILE = "/run/opscrew-benchmark-ids";
export const BENCHMARK_IDS_KEPT = 50;

/** The transient systemd unit a benchmark runs in; there is at most one on a server. */
export const BENCHMARK_UNIT = "opscrew-benchmark";

/** The label of every container a benchmark starts; its value is the run's id. */
export const BENCHMARK_LABEL = "opscrew.benchmark";

/** A run's id: 12 random lower-case hex digits. */
export const BenchmarkRunIdSchema = z.string().regex(/^[0-9a-f]{12}$/);

/** A running container, as Docker describes it. */
export const BenchmarkContainerFactSchema = z.object({
  /** Its Compose project, which is the app's name for an app of OpsCrew's; none outside Compose. */
  project: z.string().optional(),
  service: z.string().optional(),
  image: z.string(),
  /** Its memory limit in bytes; 0 without one. */
  memoryBytes: z.number().int().nonnegative(),
  /** Docker's own health state; none without a health check. */
  health: z.enum(["starting", "healthy", "unhealthy"]).optional(),
  /** The loopback web address its health check calls: the only address a benchmark may call. */
  healthUrl: z.string().optional(),
  /** Its health check is turned off, as OpsCrew does for an app without a web address. */
  webless: z.literal(true).optional(),
});
export type BenchmarkContainerFact = z.infer<typeof BenchmarkContainerFactSchema>;

/** A server's id in a benchmark's plan and report. */
export const ServerIdSchema = z.string().regex(/^[0-9a-f]{32}$/);

/** What an earlier run left or the current one has. */
export const BenchmarkRunFactSchema = z.object({
  id: BenchmarkRunIdSchema,
  /** When it was planned to end, in seconds since 1970. */
  ends: z.number().int().nonnegative().optional(),
});

/** What the look found ({@link inspectBenchmark}). */
export const BenchmarkFactsSchema = z.object({
  /**
   * The same for every app on the server and unlike any other server's: a keyed hash of
   * `/etc/machine-id`, made on the server, which is confidential itself. None without that file.
   */
  serverId: ServerIdSchema.optional(),
  cpu: z.object({ model: z.string(), cores: z.number().int().positive() }),
  arch: z.enum(["amd64", "arm64"]).optional(),
  /** `systemd-detect-virt`'s word: `none` on bare metal, else `kvm`, `xen`, `lxc`, …. */
  virtualization: z.string(),
  memory: z.object({
    totalBytes: z.number().int().nonnegative(),
    availableBytes: z.number().int().nonnegative(),
    swapBytes: z.number().int().nonnegative(),
    swapUsedBytes: z.number().int().nonnegative(),
    zram: z.boolean(),
  }),
  /**
   * The disk where a run keeps its files; `data`: the folder that holds the apps' data (never
   * an app's own) and its free space, when it is on another file system.
   */
  disk: z.object({
    totalBytes: z.number().int().nonnegative(),
    freeBytes: z.number().int().nonnegative(),
    data: z
      .object({
        path: z.string(),
        totalBytes: z.number().int().nonnegative(),
        freeBytes: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  load: z.number().nonnegative(),
  /** Seconds of the last minute, in percent, that something waited; none on an older kernel. */
  pressure: z
    .object({
      cpu: z.number().nonnegative(),
      memory: z.number().nonnegative(),
      io: z.number().nonnegative(),
    })
    .optional(),
  /** The CPU time another machine on the same host took during one second, in percent. */
  stealPercent: z.number().min(0).max(100),
  network: z.object({
    udpReceiveErrors: z.number().int().nonnegative(),
    listenOverflows: z.number().int().nonnegative(),
    conntrack: z.object({ used: z.number().int(), max: z.number().int().positive() }).optional(),
  }),
  systemd: z.boolean(),
  docker: z.boolean(),
  aptGet: z.boolean(),
  containers: z.array(BenchmarkContainerFactSchema),
  /** The folders in {@link APPS_DIR}: the apps OpsCrew set up here. */
  apps: z.array(z.string()),
  /** The systemd units of the games set up on the server itself, without a container. */
  games: z.array(z.string()),
  /** The run at work now. */
  running: BenchmarkRunFactSchema.optional(),
  /** Runs that ended without removing what they brought, as after a power cut. */
  leftovers: z.array(BenchmarkRunFactSchema),
});
export type BenchmarkFacts = z.infer<typeof BenchmarkFactsSchema>;

/**
 * `docker inspect`'s template: one line of JSON per container, with no label but Compose's two and
 * nothing of its environment, which holds secrets, but the port a health check may read there.
 */
const CONTAINER_FORMAT = [
  '{"project":{{json (index .Config.Labels "com.docker.compose.project")}}',
  '"service":{{json (index .Config.Labels "com.docker.compose.service")}}',
  `"benchmark":{{json (index .Config.Labels "${BENCHMARK_LABEL}")}}`,
  '"image":{{json .Config.Image}}',
  '"memory":{{.HostConfig.Memory}}',
  '"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}}',
  '"test":{{if .Config.Healthcheck}}{{json .Config.Healthcheck.Test}}{{else}}null{{end}}',
  '"port":[{{range .Config.Env}}{{$v := split . "="}}{{if and (eq (index $v 0) "PORT") (eq (len $v) 2)}}{{json (index $v 1)}},{{end}}{{end}}null]}',
].join(",");

/** The look's script: it reads, and writes nothing. */
export function benchmarkLookScript(): string {
  return buildScript(
    "benchmark-look",
    {
      DIR: BENCHMARK_DIR,
      UNIT: BENCHMARK_UNIT,
      APPS: APPS_DIR,
      DATA: DATA_DIR,
      FORMAT: CONTAINER_FORMAT,
    },
    `section() {
  echo "@@opscrew-section $1"; shift
  "$@" 2>/dev/null; code=$?
  echo; echo "@@opscrew-exit $code"
}
free_of() { df -P -B1 "$1" | awk 'NR==2 { print $1, $4, $2 }'; }
free_of_data() {
  for d in "$DATA" "$APPS"; do
    if [ -d "$d" ]; then free_of "$d"; echo "$d"; return 0; fi
  done
  return 1
}
server_id() {
  [ -s /etc/machine-id ] || return 1
  { printf 'opscrew-benchmark-server:'; cat /etc/machine-id; } | sha256sum | cut -c 1-32
}
stat_twice() { head -n 1 /proc/stat; sleep 1; head -n 1 /proc/stat; }
pressure() { for r in cpu memory io; do printf '%s ' "$r"; head -n 1 "/proc/pressure/$r" || return 1; done; }
containers() {
  ids=$(docker ps -q) || return 1
  [ -z "$ids" ] || docker inspect --format "$FORMAT" $ids
}
folders() { for d in "$1"/*/; do [ -d "$d" ] && [ ! -L "\${d%/}" ] && basename "$d"; done; return 0; }
runs() {
  for d in "$DIR"/*/; do
    [ -d "$d" ] && [ ! -L "\${d%/}" ] || continue
    printf '%s %s\\n' "$(basename "$d")" "$(head -n 1 "$d/ends" 2>/dev/null)"
  done
  return 0
}
section serverid server_id
section cpuinfo cat /proc/cpuinfo
section lscpu lscpu
section nproc nproc
section arch uname -m
section virt systemd-detect-virt
section meminfo cat /proc/meminfo
section swaps cat /proc/swaps
section disk free_of /var/lib
section data free_of_data
section loadavg cat /proc/loadavg
section pressure pressure
section stat stat_twice
section snmp cat /proc/net/snmp
section netstat cat /proc/net/netstat
section conntrack cat /proc/sys/net/netfilter/nf_conntrack_count /proc/sys/net/netfilter/nf_conntrack_max
section systemd test -d /run/systemd/system
section aptget command -v apt-get
section docker docker info --format '{{.ServerVersion}}'
section containers containers
section apps folders "$APPS"
section games systemctl list-unit-files --no-legend --type=service 'opscrew-gamesrv-*.service'
section runs runs
section unit systemctl is-active "$UNIT"`,
    { tolerant: true },
  );
}

/** The value of `name` in `/proc/meminfo`, in bytes. */
function meminfo(text: string, name: string): number {
  const match = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text);
  return match === null ? 0 : Number(match[1]) * 1024;
}

/** The counter `name` of the section `prefix` of `/proc/net/snmp` or `/proc/net/netstat`. */
function counter(text: string, prefix: string, name: string): number {
  const lines = text.split("\n").filter((line) => line.startsWith(`${prefix}:`));
  const at = (lines[0] ?? "").split(/\s+/).indexOf(name);
  const value = at < 1 ? Number.NaN : Number((lines[1] ?? "").split(/\s+/)[at]);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/** The first line of `/proc/stat`: the time taken by the host, and all of it. */
export function cpuTimes(line: string): { steal: number; idle: number; total: number } | undefined {
  const fields = line.trim().split(/\s+/);
  if (fields[0] !== "cpu" || fields.length < 9) return undefined;
  // user nice system idle iowait irq softirq steal; guest time is in user already.
  const times = fields.slice(1, 9).map(Number);
  if (times.some((time) => !Number.isFinite(time))) return undefined;
  return {
    steal: times[7] ?? 0,
    idle: (times[3] ?? 0) + (times[4] ?? 0),
    total: times.reduce((sum, time) => sum + time, 0),
  };
}

/** The share of the CPU time between two of `/proc/stat`'s first lines that the host took. */
export function stealPercent(first: string, last: string): number | undefined {
  const [a, b] = [cpuTimes(first), cpuTimes(last)];
  if (a === undefined || b === undefined || b.total <= a.total) return undefined;
  return Math.min(100, Math.max(0, ((b.steal - a.steal) / (b.total - a.total)) * 100));
}

/**
 * The share the host took of the CPU time that was asked for while something was at work, over
 * pairs of `/proc/stat`'s first line: the work done and the time taken, without the idle time.
 */
export function busyStealPercent(
  readings: readonly (readonly [first: string, last: string])[],
): number | undefined {
  let taken = 0;
  let asked = 0;
  for (const [first, last] of readings) {
    const [a, b] = [cpuTimes(first), cpuTimes(last)];
    if (a === undefined || b === undefined) continue;
    taken += Math.max(0, b.steal - a.steal);
    asked += Math.max(0, b.total - b.idle - (a.total - a.idle));
  }
  return asked === 0 ? undefined : Math.min(100, (taken / asked) * 100);
}

const LOOPBACK = String.raw`\bhttp:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):`;
const URL_PATH = "/[A-Za-z0-9._~,=:@%/?+-]*";
/** How a health check names its port: the number, or the container's `PORT` in a shell. */
const PORT = String.raw`(\d{1,5}|\$PORT\b|\$\{PORT\})`;

/** The ways a health check says which loopback address it calls: the port, then the path. */
const HEALTH_CHECKS: readonly RegExp[] = [
  // `http://127.0.0.1:3000/healthz`.
  new RegExp(`${LOOPBACK}${PORT}(${URL_PATH})?`),
  // The port from the environment, as OpsCrew's checks in JavaScript, Python, Ruby and PHP do:
  // `'http://127.0.0.1:'+process.env.PORT+'/healthz'`.
  new RegExp(
    `${LOOPBACK}'\\s*[+.]\\s*(process\\.env\\.PORT|os\\.environ\\['PORT'\\]|ENV\\['PORT'\\]|getenv\\('PORT'\\))\\s*[+.]\\s*'(${URL_PATH})'`,
  ),
  // OpsCrew's check in bash: `/dev/tcp/127.0.0.1/3000`, and the path as printf's word.
  new RegExp(`/dev/tcp/127\\.0\\.0\\.1/${PORT}\\s.*'GET %s HTTP[^']*' '(${URL_PATH})'`),
];

/**
 * The loopback web address `test` (a container's health check) calls, or none. `port` is the
 * container's own `PORT`, which the check may read.
 */
export function healthUrlOf(
  test: readonly string[] | null | undefined,
  port?: string | null,
): string | undefined {
  if (!Array.isArray(test)) return undefined;
  const text = test.join(" ");
  for (const pattern of HEALTH_CHECKS) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const named = /^\d+$/.test(match[1] ?? "") ? match[1] : port;
    if (!/^\d{1,5}$/.test(named ?? "")) return undefined;
    const number = Number(named);
    if (number < 1 || number > 65535) return undefined;
    return `http://127.0.0.1:${number}${match[2] ?? "/"}`;
  }
  return undefined;
}

const ContainerLineSchema = z.object({
  project: z.string().nullable(),
  service: z.string().nullable(),
  benchmark: z.string().nullable(),
  image: z.string(),
  memory: z.number().int().nonnegative().catch(0),
  health: z.enum(["starting", "healthy", "unhealthy"]).nullable().catch(null),
  test: z.array(z.string()).nullable().catch(null),
  port: z.array(z.string().nullable()).catch([]),
});

function container(line: string): BenchmarkContainerFact[] {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return [];
  }
  const parsed = ContainerLineSchema.safeParse(value);
  // A benchmark's own container isn't something that runs on the server.
  if (!parsed.success || parsed.data.benchmark) return [];
  const { project, service, image, memory, health, test, port } = parsed.data;
  // The last one counts, as in the container.
  const healthUrl = healthUrlOf(
    test,
    port.findLast((value) => value !== null),
  );
  return [
    {
      ...(project ? { project } : {}),
      ...(service ? { service } : {}),
      image,
      memoryBytes: memory,
      ...(health === null ? {} : { health }),
      ...(healthUrl === undefined ? {} : { healthUrl }),
      ...(test?.[0] === "NONE" ? { webless: true as const } : {}),
    },
  ];
}

const APP_FOLDER = /^[a-z0-9][a-z0-9-]*$/;
const GAME_UNIT = /^opscrew-gamesrv-[a-z0-9-]+\.service$/;

/** Reads the look's output. Pure: tests feed it recorded output. */
export function parseBenchmarkLook(output: string): BenchmarkFacts {
  const sections = splitSections(output);
  const text = (name: string): string => {
    const section = sections.get(name);
    return section === undefined || section.exit !== 0 ? "" : section.text.trim();
  };
  const lines = (name: string): string[] =>
    text(name)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  const memory = text("meminfo");
  // An Arm server's /proc/cpuinfo has no model name, so lscpu's is the second choice.
  const model =
    /^model name\s*:\s*(.+)$/m.exec(text("cpuinfo"))?.[1] ??
    /^Model name:\s*(.+)$/m.exec(text("lscpu"))?.[1] ??
    "unknown";
  const machine = text("arch");
  const disk = text("disk").split(/\s+/);
  const data = text("data").split(/\s+/);
  const waits = Object.fromEntries(
    lines("pressure").map((line) => [
      line.split(" ")[0] ?? "",
      Number(/avg60=([\d.]+)/.exec(line)?.[1] ?? Number.NaN),
    ]),
  );
  const pressure = { cpu: waits.cpu, memory: waits.memory, io: waits.io };
  const [first = "", last = ""] = lines("stat");
  const [used, max] = lines("conntrack").map(Number);
  // `systemctl is-active` prints the state and fails unless it is `active`.
  const active = /^(active|activating|deactivating|reloading)$/m.test(
    sections.get("unit")?.text ?? "",
  );
  const runs = lines("runs").flatMap((line) => {
    const [id, ends] = line.split(" ");
    if (!BenchmarkRunIdSchema.safeParse(id).success) return [];
    const end = Number(ends);
    return [{ id: id as string, ...(ends && Number.isInteger(end) ? { ends: end } : {}) }];
  });
  const newest = [...runs].sort((a, b) => (b.ends ?? 0) - (a.ends ?? 0))[0];
  const running = active ? newest : undefined;
  const serverId = ServerIdSchema.safeParse(text("serverid"));
  return BenchmarkFactsSchema.parse({
    ...(serverId.success ? { serverId: serverId.data } : {}),
    cpu: { model: model.trim(), cores: Math.max(1, Number(text("nproc")) || 1) },
    ...(machine === "x86_64" ? { arch: "amd64" } : machine === "aarch64" ? { arch: "arm64" } : {}),
    // It prints `none` and fails on bare metal.
    virtualization: (sections.get("virt")?.text ?? "").trim().split("\n")[0] || "unknown",
    memory: {
      totalBytes: meminfo(memory, "MemTotal"),
      availableBytes: meminfo(memory, "MemAvailable"),
      swapBytes: meminfo(memory, "SwapTotal"),
      swapUsedBytes: Math.max(0, meminfo(memory, "SwapTotal") - meminfo(memory, "SwapFree")),
      zram: /^\/dev\/zram\d/m.test(text("swaps")),
    },
    disk: {
      totalBytes: Number(disk[2]) || 0,
      freeBytes: Number(disk[1]) || 0,
      ...(data[0] && data[3] && data[0] !== disk[0]
        ? {
            data: {
              path: data[3],
              totalBytes: Number(data[2]) || 0,
              freeBytes: Number(data[1]) || 0,
            },
          }
        : {}),
    },
    load: Number(text("loadavg").split(" ")[0]) || 0,
    ...(Object.values(pressure).every((value) => Number.isFinite(value)) ? { pressure } : {}),
    stealPercent: stealPercent(first, last) ?? 0,
    network: {
      udpReceiveErrors: counter(text("snmp"), "Udp", "InErrors"),
      listenOverflows: counter(text("netstat"), "TcpExt", "ListenOverflows"),
      ...(used !== undefined && max !== undefined && max > 0 ? { conntrack: { used, max } } : {}),
    },
    systemd: sections.get("systemd")?.exit === 0,
    docker: sections.get("docker")?.exit === 0 && text("docker") !== "",
    aptGet: sections.get("aptget")?.exit === 0,
    containers: lines("containers").flatMap(container),
    apps: lines("apps").filter((name) => APP_FOLDER.test(name)),
    games: lines("games")
      .map((line) => line.split(/\s+/)[0] ?? "")
      .filter((unit) => GAME_UNIT.test(unit)),
    ...(running === undefined ? {} : { running }),
    leftovers: runs.filter((run) => run !== running),
  });
}

/**
 * Reads the server for a benchmark through `remote`, the login that reaches Docker, and changes
 * nothing there.
 * @throws OpsCrewError `COMMAND_FAILED` when the server can't be read.
 */
export async function inspectBenchmark(remote: RemoteExec): Promise<BenchmarkFacts> {
  const failed = (cause?: unknown) =>
    new OpsCrewError("COMMAND_FAILED", "OpsCrew could not read the server's hardware and load.", {
      hint: "Check that the server is on and reachable over SSH, then try again.",
      ...(cause === undefined ? {} : { cause }),
    });
  const result = await remote
    .run(asLogin(benchmarkLookScript()), { timeoutMs: 60_000 })
    .catch((error: unknown) => {
      throw failed(error);
    });
  if (result.exitCode !== 0 || !result.stdout.includes("@@opscrew-section unit")) throw failed();
  return parseBenchmarkLook(result.stdout);
}
