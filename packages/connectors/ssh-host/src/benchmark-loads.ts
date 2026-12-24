// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion in scripts.
/**
 * The benchmark's own measurements (feature 106, plan decisions 2, 3 and 11): small fixed scripts
 * that run in a throwaway container with the unpacked tools at `$T` and the run's work folder at
 * `$W`, or without Docker as the user `nobody` on the server itself. Each prints one tool's output,
 * which OpsCrew parses.
 */
import type { BenchmarkPlan, BenchmarkTest } from "./benchmark-plan";

/** Where the unpacked tools are: `$T/usr/bin` and the like, never on the server's own path. */
export const TOOL_ENVIRONMENT = `T=\${T:-/t}; W=\${W:-/work}; A=$(uname -m)-linux-gnu
PATH="$T/bin:$T/usr/bin:$T/usr/sbin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
LD_LIBRARY_PATH="$T/usr/lib/$A:$T/lib/$A:$T/usr/lib/$A/ceph:$T/usr/lib/$A/glusterfs"
MARIADB_PLUGIN_DIR="$T/usr/lib/$A/libmariadb3/plugin"
export T W PATH LD_LIBRARY_PATH MARIADB_PLUGIN_DIR
`;

/** The tools a test needs; one that isn't there leaves the test out. */
export const TEST_TOOLS: Readonly<Record<BenchmarkTest["kind"], readonly string[]>> = {
  cpu: ["sysbench"],
  memory: ["sysbench"],
  disk: ["fio"],
  tls: ["openssl"],
  wake: ["cyclictest"],
  web: ["oha"],
  game: ["python3"],
  // A service's steps say themselves what they run; the container it needs comes from the plan.
  service: [],
  sqlite: ["python3"],
  internet: [],
};

/**
 * Fetches the packages with the server's (or the image's) own apt and unpacks them. apt gets its
 * own lists, cache and settings in the run's folder, so it installs nothing, writes to no folder of
 * the system and runs none of its hooks; only the proxy settings are taken over. A package that
 * isn't there leaves out the tests that need it. Prints `have <tool>` for each tool that starts.
 */
export function prepareToolsScript(tools: BenchmarkPlan["tools"]): string {
  const downloads = tools.downloads.map(
    (file) => `fetch '${file.url}' '${file.sha256}' "$T/bin/${file.name}"`,
  );
  return `set -u
mkdir -p "$T/apt/lists/partial" "$T/apt/cache/archives/partial" "$T/apt/tmp" "$T/apt/none" "$T/bin"
export TMPDIR="$T/apt/tmp" DEBIAN_FRONTEND=noninteractive LC_ALL=C
( umask 077; { apt-config dump | grep '^Acquire::'
  printf '%s\\n' "Dir::Etc::main \\"$T/apt/none/none\\";" "Dir::Etc::parts \\"$T/apt/none\\";" \\
    "Dir::State::lists \\"$T/apt/lists\\";" "Dir::Cache \\"$T/apt/cache\\";" 'Debug::NoLocking "1";' \\
    'APT::Sandbox::User "";' 'APT::Install-Recommends "0";'
} > "$T/apt/conf" )
APT_CONFIG="$T/apt/conf"; export APT_CONFIG
( unset LD_LIBRARY_PATH
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  apt-get -qq update
  for p in ${tools.packages.join(" ")}; do
    apt-get -qq -y install --download-only "$p" || echo "no package $p"
  done
  for d in "$T"/apt/cache/archives/*.deb; do [ -f "$d" ] && dpkg-deb -x "$d" "$T"; done
) >&2 2>&1
cat "$T"/usr/share/ca-certificates/mozilla/*.crt > "$T/ca.pem" 2>/dev/null || rm -f "$T/ca.pem"
rm -rf "$T/apt"
fetch() {
  ca=''; if [ -s "$T/ca.pem" ]; then ca="--cacert $T/ca.pem"; fi
  curl -fsSL --retry 2 --max-time 120 $ca -o "$3.part" "$1" >&2 || return 0
  if [ "$(sha256sum "$3.part" | cut -d' ' -f1)" = "$2" ]; then chmod 755 "$3.part" && mv "$3.part" "$3"
  else rm -f "$3.part"; echo "the checksum of $1 is wrong" >&2; fi
}
${downloads.join("\n")}
have() { t=$1; shift; if "$@" > /dev/null 2>&1; then echo "have $t"; fi; }
have sysbench sysbench --version
have fio fio --version
have openssl openssl version
have cyclictest cyclictest --help
have python3 python3 -c 'import json, socket, sqlite3, time'
have curl curl --version
have oha oha --version
exit 0`;
}

/** One measurement of a test: its name in the results and its script. */
export interface Load {
  id: string;
  script: string;
  /** The CPUs it may use; all of them when absent. */
  cpus?: number;
  /** Once instead of the test's own number of runs. */
  once?: boolean;
  limitSeconds: number;
  /** It needs CAP_SYS_NICE: `cyclictest` asks for a real-time priority once, whatever it uses. */
  nice?: boolean;
}

/** `fio` on the run's one file, past the page cache, with its result as JSON. */
function fio(name: string, args: string): string {
  return `fio --name=${name} --filename="$W/disk" --direct=1 --group_reporting --output-format=json ${args}`;
}

/**
 * Asks a game for its status over and over (Valve's A2S_INFO, what its health check asks too) and
 * prints how long each answer took, in milliseconds.
 */
const A2S_SCRIPT = `import json, socket, sys, time
port, seconds = int(sys.argv[1]), float(sys.argv[2])
ask = b"\\xff\\xff\\xff\\xffTSource Engine Query\\x00"
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.settimeout(1.5)
s.connect(("127.0.0.1", port))
times, lost, challenge = [], 0, b""
end = time.monotonic() + seconds
while time.monotonic() < end:
    began = time.perf_counter()
    try:
        s.send(ask + challenge)
        reply = s.recv(4096)
        if reply[4:5] == b"A" and len(reply) >= 9:
            challenge = reply[5:9]
            s.send(ask + challenge)
            reply = s.recv(4096)
        if reply[4:5] in (b"I", b"m"):
            times.append(round((time.perf_counter() - began) * 1000, 3))
        else:
            lost += 1
    except OSError:
        lost += 1
        challenge = b""
    time.sleep(max(0, 0.1 - (time.perf_counter() - began)))
times.sort()
at = lambda share: times[min(len(times) - 1, int(len(times) * share))] if times else None
print(json.dumps({"answers": len(times), "lost": lost, "p50": at(0.5), "p99": at(0.99), "max": at(1)}))`;

/** SQLite with a write-ahead log and a sync at every commit, as an app that keeps its data safe. */
const SQLITE_SCRIPT = `import json, os, random, sqlite3, sys, time
path, seconds = sys.argv[1], float(sys.argv[2])
new = not os.path.exists(path)
db = sqlite3.connect(path, isolation_level=None)
db.execute("PRAGMA journal_mode=WAL")
db.execute("PRAGMA synchronous=FULL")
ROWS = 50000
if new:
    db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, body TEXT)")
    db.execute("BEGIN")
    db.executemany("INSERT INTO t VALUES (?, ?, ?)", ((i, "name %d" % i, "x" * 200) for i in range(ROWS)))
    db.execute("COMMIT")
def run(work):
    times, end = [], time.monotonic() + seconds
    while time.monotonic() < end:
        began = time.perf_counter()
        work()
        times.append(time.perf_counter() - began)
    times.sort()
    return {"rate": round(len(times) / seconds, 1), "p50": round(times[len(times) // 2] * 1000, 4),
            "p99": round(times[int(len(times) * 0.99)] * 1000, 4)}
def read():
    db.execute("SELECT name, body FROM t WHERE id = ?", (random.randrange(ROWS),)).fetchone()
def write():
    db.execute("BEGIN IMMEDIATE")
    db.execute("UPDATE t SET body = ? WHERE id = ?", ("y" * 200, random.randrange(ROWS)))
    db.execute("INSERT INTO t (name, body) VALUES ('new', ?)", ("z" * 200,))
    db.execute("COMMIT")
print(json.dumps({"read": run(read), "write": run(write)}))`;

/** The measurements of `test`, in order; a service's and the internet's are made elsewhere. */
export function loadsOf(test: BenchmarkTest, cores: number): Load[] {
  switch (test.kind) {
    case "cpu":
      return [
        {
          id: "run",
          script: `sysbench cpu --cpu-max-prime=20000 --threads=${test.threads} --time=${test.runSeconds} run`,
          cpus: test.threads,
          limitSeconds: test.runSeconds + 15,
        },
      ];
    case "memory":
      return test.threads.flatMap((threads) =>
        (["seq", "rnd"] as const).flatMap((mode) =>
          (["read", "write"] as const).map((operation) => ({
            id: `${mode}-${operation}-${threads === 1 ? "one" : "all"}`,
            // The threads share one block, so the test needs the same memory on any CPU.
            script: `sysbench memory --memory-block-size=${test.blockMb}M --memory-total-size=100T --memory-scope=global --memory-access-mode=${mode} --memory-oper=${operation} --threads=${threads} --time=${test.runSeconds} run`,
            cpus: threads,
            // A pass over the whole block at random places can take several seconds.
            limitSeconds: test.runSeconds + 30,
          })),
        ),
      );
    case "disk":
      return [
        {
          id: "fill",
          script: fio(
            "fill",
            `--rw=write --bs=1M --size=${test.fileMb}M --ioengine=libaio --iodepth=8 --end_fsync=1`,
          ),
          once: true,
          limitSeconds: 180,
        },
        {
          id: "random-read",
          script: fio(
            "read",
            `--rw=randread --bs=4k --size=${test.fileMb}M --ioengine=libaio --iodepth=32 --time_based --runtime=${test.runSeconds}`,
          ),
          limitSeconds: test.runSeconds + 20,
        },
        {
          id: "random-write",
          script: fio(
            "write",
            `--rw=randwrite --bs=4k --size=${test.fileMb}M --io_size=${test.ioMb}M --ioengine=libaio --iodepth=32 --runtime=${test.runSeconds}`,
          ),
          limitSeconds: test.runSeconds + 20,
        },
        {
          id: "synced-write",
          script: fio(
            "sync",
            `--rw=write --bs=4k --size=${test.fileMb}M --io_size=${test.syncMb}M --ioengine=sync --fdatasync=1 --runtime=${test.runSeconds}`,
          ),
          limitSeconds: test.runSeconds + 20,
        },
      ];
    case "tls":
      return [
        {
          id: "sign",
          script: `openssl speed -seconds ${test.runSeconds} -mr ecdsap256 ecdhx25519`,
          cpus: 1,
          limitSeconds: test.runSeconds * 3 + 15,
        },
      ];
    case "wake":
      return [
        {
          id: "run",
          script: `cyclictest --policy=other --threads=1 --interval=1000 --duration=${test.runSeconds} --quiet --json="$W/wake.json" > /dev/null && cat "$W/wake.json"`,
          nice: true,
          limitSeconds: test.runSeconds + 15,
        },
      ];
    case "web":
      return [
        {
          id: "run",
          script: `oha --no-tui --output-format json -z ${test.runSeconds}s -q ${test.ratePerSecond} -c 10 -t 5s --latency-correction --redirect 0 '${test.url}'`,
          limitSeconds: test.runSeconds + 20,
        },
      ];
    case "game": {
      const ask = `python3 -c "$A2S" ${test.port} ${test.runSeconds}`;
      const define = `A2S=$(cat <<'PY'\n${A2S_SCRIPT}\nPY\n)\n`;
      const limitSeconds = test.runSeconds + 15;
      return [
        { id: "idle", script: `${define}${ask}`, limitSeconds },
        ...(test.busy
          ? [
              {
                id: "busy",
                script: `${define}python3 -c 'import sys, time
end = time.monotonic() + float(sys.argv[1])
while time.monotonic() < end: pass' ${test.runSeconds + 1} &\n${ask}; code=$?; wait; exit $code`,
                cpus: Math.min(2, cores),
                limitSeconds,
              },
            ]
          : []),
      ];
    }
    case "sqlite":
      return [
        {
          id: "run",
          script: `S=$(cat <<'PY'\n${SQLITE_SCRIPT}\nPY\n)\npython3 -c "$S" "$W/app.db" ${test.runSeconds}`,
          limitSeconds: test.runSeconds * 2 + 45,
        },
      ];
    case "service":
    case "internet":
      return [];
  }
}

/**
 * M-Lab's NDT 7 client in the pinned Node image: a `Worker` made of a worker thread stands in for
 * the browser's, and the last figures of each direction are printed as one line of JSON. It agrees
 * to M-Lab's policy only because the user did (FR-10619): the plan has this test only then.
 */
export const INTERNET_SCRIPT = `import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Worker as Thread } from "node:worker_threads";
const version = process.argv[3];
const folder = process.argv[2];
globalThis.Worker = class {
  constructor(file) {
    const source = readFileSync(file, "utf8");
    const shim = 'const { parentPort } = require("node:worker_threads"); globalThis.self = globalThis; self.postMessage = (m) => parentPort.postMessage(m); parentPort.on("message", (data) => self.onmessage?.({ data }));';
    this.thread = new Thread(shim + "\\n" + source, { eval: true });
    this.thread.on("message", (data) => this.onmessage?.({ data }));
    this.thread.on("error", (error) => this.onerror?.(error));
  }
  postMessage(data) { this.thread.postMessage(data); }
  terminate() { void this.thread.terminate(); }
};
const require = createRequire(import.meta.url);
const ndt7 = require(folder + "/package/src/ndt7.js");
const out = {};
const keep = (way) => ({ LastClientMeasurement: client, LastServerMeasurement: server }) => {
  const tcp = server?.TCPInfo;
  out[way] = {
    mbps: client?.MeanClientMbps,
    ...(tcp ? { minRttMs: tcp.MinRTT / 1000, sentBytes: tcp.BytesSent, resentBytes: tcp.BytesRetrans } : {}),
  };
};
const code = await ndt7.test(
  {
    userAcceptedDataPolicy: true,
    downloadworkerfile: folder + "/package/src/ndt7-download-worker.js",
    uploadworkerfile: folder + "/package/src/ndt7-upload-worker.js",
    metadata: { client_name: "opscrew-benchmark", client_version: version },
  },
  { downloadComplete: keep("download"), uploadComplete: keep("upload"), error: (error) => console.error(String(error)) },
);
console.log(JSON.stringify({ code, ...out }));
process.exit(0);
`;
