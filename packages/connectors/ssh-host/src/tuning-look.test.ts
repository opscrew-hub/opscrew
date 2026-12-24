// Feature 106 (T10607): what advise reads before it proposes a kernel setting, FR-10612.
import { cpSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ShellHarness } from "./__fixtures__/shell-harness";
import { parseTuningLook, tuningLookScript } from "./tuning-look";

const APP = "a".repeat(64);
const CACHE = "c".repeat(64);
const SIDE = "d".repeat(64);

interface Counts {
  udp?: [receive: number, send: number];
  udp6?: [receive: number, send: number];
  overflows?: number;
  tcp?: [sent: number, resent: number];
}

const snmp = ({ udp = [0, 0], tcp = [0, 0] }: Counts) => `Ip: Forwarding DefaultTTL
Ip: 1 64
Tcp: RtoAlgorithm ActiveOpens InSegs OutSegs RetransSegs InErrs
Tcp: 1 12 900 ${tcp[0]} ${tcp[1]} 0
Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors
Udp: 5000 3 9 4000 ${udp[0]} ${udp[1]}
UdpLite: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors
UdpLite: 77 77 77 77 77 77
`;
const netstat = ({ overflows = 0 }: Counts) => `TcpExt: SyncookiesSent ListenOverflows ListenDrops
TcpExt: 4 ${overflows} 99
IpExt: InNoRoutes InTruncatedPkts
IpExt: 1 1
`;
const snmp6 = ({ udp6 = [0, 0] }: Counts) =>
  `Ip6InReceives                   	12\nUdp6RcvbufErrors                	${udp6[0]}\nUdp6SndbufErrors                	${udp6[1]}\n`;

/** `/proc/net/tcp`: listening on 3000, two connections out of 32768 and 60999, one in on 3000. */
const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1
   1: 0100007F:8000 0200007F:01BB 01 00000000:00000000 00:00000000 00000000  1000        0 2 1
   2: 0100007F:EE47 0200007F:01BB 06 00000000:00000000 00:00000000 00000000  1000        0 3 1
   3: 0100007F:8000 0300007F:01BB 01 00000000:00000000 00:00000000 00000000  1000        0 4 1
   4: 0100007F:0BB8 0300007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 5 1
`;

describe.skipIf(process.platform === "win32")("the look at the kernel's counters", () => {
  let h: ShellHarness;
  beforeEach(() => {
    h = new ShellHarness();
    // Nothing of the machine the test runs on is read but by these.
    h.stub("docker", "exit 1");
    h.stub("nsenter", 'shift 3\nexec "$@"');
    h.stub("ss", "exit 1");
    h.stub("modprobe", "exit 1");
    h.stub("systemd-detect-virt", "echo none; exit 1");
    // What the kernel counted meanwhile is there after the wait.
    h.stub("sleep", `cp -R "$S/later/." '${h.root}/'`);
    mkdirSync(h.native("/state/later/proc"), { recursive: true });
  });
  afterEach(() => h.dispose());

  const link = (path: string, target: string) => {
    mkdirSync(dirname(h.native(path)), { recursive: true });
    symlinkSync(target, h.native(path));
  };
  const process_ = (pid: number, net: string, pidSpace = "pid:[1]") => {
    link(`/proc/${pid}/ns/net`, net);
    link(`/proc/${pid}/ns/pid`, pidSpace);
  };
  /** Both readings of one network. */
  const network = (pid: number, first: Counts, last: Counts) => {
    for (const [root, counts] of [
      ["", first],
      ["/state/later", last],
    ] as const) {
      h.write(`${root}/proc/${pid}/net/snmp`, snmp(counts));
      h.write(`${root}/proc/${pid}/net/netstat`, netstat(counts));
      h.write(`${root}/proc/${pid}/net/snmp6`, snmp6(counts));
    }
  };
  const look = () => {
    const done = h.run(tuningLookScript());
    expect(done.stderr).toBe("");
    expect(done.status).toBe(0);
    return parseTuningLook(done.stdout);
  };

  it("reads a server with containers, each network's counters by itself", () => {
    process_(1, "net:[1]");
    network(1, { tcp: [4_000_000_000, 100] }, { tcp: [4_000_002_000, 150], udp: [2, 1] });
    process_(100, "net:[100]", "pid:[100]");
    network(
      100,
      { udp: [10, 5], udp6: [1, 0], overflows: 7 },
      { udp: [13, 5], udp6: [3, 4], overflows: 9 },
    );
    h.write("/proc/100/net/tcp", TCP);
    h.write(
      "/proc/100/limits",
      "Max open files            1024                 524288               files\n",
    );
    for (const fd of [0, 1, 2]) h.write(`/proc/100/fd/${fd}`, "");
    h.write(
      "/proc/101/limits",
      "Max open files            4                    4                    files\n",
    );
    for (const fd of [0, 1, 2]) h.write(`/proc/101/fd/${fd}`, "");
    // Valkey turned huge pages off for itself, a Redis in the app's container didn't.
    h.write("/proc/200/comm", "valkey-server\n");
    h.write("/proc/200/status", "Name:\tvalkey-server\nTHP_enabled:\t0\n");
    h.write("/proc/101/comm", "redis-server\n");
    h.write("/proc/101/status", "Name:\tredis-server\nTHP_enabled:\t1\n");
    // The cache uses the app's network, the side container the server's.
    process_(200, "net:[100]", "pid:[200]");
    process_(300, "net:[1]", "pid:[300]");
    // PostgreSQL in a container has its own processes; MongoDB is the server's.
    h.write("/proc/100/comm", "postgres\n");
    h.write("/proc/400/comm", "mongod\n");
    process_(400, "net:[1]");
    h.write("/proc/sys/net/core/somaxconn", "4096\n");
    h.write("/proc/sys/net/ipv4/tcp_max_syn_backlog", "512\n");
    h.write("/proc/sys/net/ipv4/ip_local_port_range", "32768\t60999\n");
    h.write("/proc/sys/net/ipv4/tcp_available_congestion_control", "reno cubic bbr\n");
    h.write("/proc/sys/net/netfilter/nf_conntrack_count", "800\n");
    h.write("/proc/sys/net/netfilter/nf_conntrack_max", "1000\n");
    h.write("/proc/net/softnet_stat", "000000ff 0000000a 00000001\n000000ff 00000000 00000001\n");
    h.write(
      "/state/later/proc/net/softnet_stat",
      "000001ff 0000001a 00000001\n000000ff 00000001 0\n",
    );
    h.write("/proc/meminfo", "MemTotal:        4000 kB\nMemFree: 1 kB\nMemAvailable:    3000 kB\n");
    h.write("/proc/vmstat", "pswpin 100\npswpout 200\n");
    h.write("/state/later/proc/vmstat", "pswpin 150\npswpout 500\n");
    h.stub(
      "ss",
      "printf 'LISTEN 0 511 0.0.0.0:3000 0.0.0.0:*\\nLISTEN 0 128 0.0.0.0:22 0.0.0.0:*\\n'",
    );
    const line = (id: string, pid: number, service: string, image: string, memory: number) =>
      JSON.stringify({ id, pid, project: "shop", service, image, memory });
    h.write(
      "/state/containers",
      `${line(APP, 100, "app", "ghcr.io/example/shop:1", 0)}\n${line(CACHE, 200, "cache", "redis:8", 256)}\n${`{"id":"${SIDE}","pid":300,"project":null,"service":null,"image":"postgres:17","memory":0}`}\n`,
    );
    h.stub(
      "docker",
      `case "$1" in
  ps) printf '%s\\n' ${APP} ${CACHE} ${SIDE} ;;
  inspect) cat "$S/containers" ;;
  top) if [ "$2" = ${APP} ]; then printf 'PID\\n100\\n101\\n102\\n'; elif [ "$2" = ${CACHE} ]; then printf 'PID\\n200\\n'; else exit 1; fi ;;
esac`,
    );
    for (const app of ["shop", "blog"]) h.write(`/srv/apps/${app}/compose.yaml`, "");
    const limits = {
      somaxconn: 4096,
      synBacklog: 512,
      ports: { low: 32768, high: 60999, used: 2 },
      longestQueue: 511,
    };
    expect(look()).toEqual({
      virtualization: "none",
      memoryFree: 0.75,
      swappedPages: 350,
      compressedSwap: false,
      packetsDropped: 17,
      conntrack: { used: 800, max: 1000 },
      bbr: true,
      apps: ["blog", "shop"],
      outside: ["mongodb"],
      host: {
        counts: { udpReceive: 2, udpSend: 1, listenOverflows: 0, sent: 2000, resent: 50 },
        limits: { ...limits, ports: { ...limits.ports, used: 0 } },
      },
      containers: [
        {
          project: "shop",
          service: "app",
          image: "ghcr.io/example/shop:1",
          memoryBytes: 0,
          counts: { udpReceive: 5, udpSend: 4, listenOverflows: 2, sent: 0, resent: 0 },
          limits,
          files: { used: 3, limit: 4 },
          hugePages: true,
        },
        { project: "shop", service: "cache", image: "redis:8", memoryBytes: 256, hugePages: false },
        { image: "postgres:17", memoryBytes: 0 },
      ],
    });
    // Nothing but these was called, and nothing was written.
    expect(new Set(h.calls().map((call) => call.split(" ")[0]))).toEqual(
      new Set(["docker", "nsenter", "ss", "sleep", "systemd-detect-virt"]),
    );
    expect(h.calls().filter((call) => /docker (?!ps|inspect|top)/.test(call))).toEqual([]);
  });

  it("reads a small server without Docker, IPv6 and the firewall's counters", () => {
    process_(1, "net:[1]");
    h.write("/proc/1/net/snmp", snmp({ tcp: [10, 0] }));
    h.write("/proc/1/net/netstat", netstat({}));
    cpSync(h.native("/proc/1/net"), h.native("/state/later/proc/1/net"), { recursive: true });
    h.write("/proc/swaps", "Filename Type Size Used Priority\n/dev/zram0 partition 1 0 100\n");
    expect(look()).toEqual({
      virtualization: "none",
      memoryFree: 0,
      swappedPages: 0,
      compressedSwap: true,
      packetsDropped: 0,
      bbr: false,
      apps: [],
      outside: [],
      host: { counts: { udpReceive: 0, udpSend: 0, listenOverflows: 0, sent: 0, resent: 0 } },
      containers: [],
    });
  });

  it("takes nothing from an output that was cut", () => {
    expect(parseTuningLook("counts first host 1 2 3 4 5 6 7\n")).toBeUndefined();
  });
});
