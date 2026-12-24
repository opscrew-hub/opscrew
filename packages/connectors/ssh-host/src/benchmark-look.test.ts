// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameters in health checks.
/** What the benchmark reads on servers of different sizes and kinds (feature 106, FR-10601). */
import { describe, expect, it } from "vitest";
import {
  benchmarkLookScript,
  busyStealPercent,
  healthUrlOf,
  inspectBenchmark,
  parseBenchmarkLook,
  stealPercent,
} from "./benchmark-look";

const CLOUD: Record<string, [text: string, exit?: number]> = {
  serverid: ["00112233445566778899aabbccddeeff"],
  cpuinfo: ["processor\t: 0\nmodel name\t: AMD EPYC-Rome Processor\nprocessor\t: 1\n"],
  lscpu: ["", 127],
  nproc: ["2"],
  arch: ["x86_64"],
  virt: ["kvm"],
  meminfo: [
    "MemTotal:        3911244 kB\nMemFree:          219312 kB\nMemAvailable:    2411088 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB",
  ],
  swaps: ["Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority"],
  disk: ["/dev/sda1 30064771072 80000000000"],
  data: ["/dev/sda1 30064771072 80000000000\n/srv/data"],
  loadavg: ["0.42 0.30 0.20 1/250 12345"],
  pressure: [
    "cpu some avg10=1.00 avg60=2.50 avg300=1.00 total=1\nmemory some avg10=0.00 avg60=0.10 avg300=0.00 total=1\nio some avg10=0.00 avg60=0.75 avg300=0.00 total=1",
  ],
  stat: ["cpu  1000 0 500 80000 100 0 50 200 0 0\ncpu  1010 0 510 80160 100 0 50 220 0 0"],
  snmp: [
    "Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors\nUdp: 1000 3 17 900 17\nUdpLite: InDatagrams NoPorts InErrors\nUdpLite: 0 0 0",
  ],
  netstat: ["TcpExt: SyncookiesSent ListenOverflows ListenDrops\nTcpExt: 0 4 4"],
  conntrack: ["120\n65536"],
  systemd: [""],
  aptget: ["/usr/bin/apt-get"],
  docker: ["28.3.0"],
  containers: [
    [
      '{"project":"shop","service":"app","benchmark":"","image":"ghcr.io/acme/shop@sha256:1","memory":536870912,"health":"healthy","test":["CMD","node","-e","fetch(\'http://127.0.0.1:3000/healthz\').then(r => process.exit(r.ok ? 0 : 1))"]}',
      '{"project":"shop","service":"db","benchmark":"","image":"postgres:17-alpine@sha256:2","memory":536870912,"health":"healthy","test":["CMD-SHELL","pg_isready"]}',
      '{"project":"","service":"","benchmark":"","image":"traefik:3","memory":0,"health":null,"test":null}',
      '{"project":"","service":"","benchmark":"0123456789ab","image":"debian","memory":0,"health":null,"test":null}',
      "not json",
    ].join("\n"),
  ],
  apps: ["blog\nshop"],
  games: ["opscrew-gamesrv-arena.service enabled enabled\nother.service enabled enabled"],
  runs: [""],
  unit: ["inactive", 3],
};

function output(change: Record<string, [string, number?]> = {}): string {
  return Object.entries({ ...CLOUD, ...change })
    .map(([name, [text, exit = 0]]) => `@@opscrew-section ${name}\n${text}\n@@opscrew-exit ${exit}`)
    .join("\n");
}

describe("the look", () => {
  it("reads a cloud server with two apps", () => {
    expect(parseBenchmarkLook(output())).toEqual({
      serverId: "00112233445566778899aabbccddeeff",
      cpu: { model: "AMD EPYC-Rome Processor", cores: 2 },
      arch: "amd64",
      virtualization: "kvm",
      memory: {
        totalBytes: 3911244 * 1024,
        availableBytes: 2411088 * 1024,
        swapBytes: 0,
        swapUsedBytes: 0,
        zram: false,
      },
      disk: { totalBytes: 80000000000, freeBytes: 30064771072 },
      load: 0.42,
      pressure: { cpu: 2.5, memory: 0.1, io: 0.75 },
      stealPercent: 10,
      network: { udpReceiveErrors: 17, listenOverflows: 4, conntrack: { used: 120, max: 65536 } },
      systemd: true,
      docker: true,
      aptGet: true,
      containers: [
        {
          project: "shop",
          service: "app",
          image: "ghcr.io/acme/shop@sha256:1",
          memoryBytes: 536870912,
          health: "healthy",
          healthUrl: "http://127.0.0.1:3000/healthz",
        },
        {
          project: "shop",
          service: "db",
          image: "postgres:17-alpine@sha256:2",
          memoryBytes: 536870912,
          health: "healthy",
        },
        { image: "traefik:3", memoryBytes: 0 },
      ],
      apps: ["blog", "shop"],
      games: ["opscrew-gamesrv-arena.service"],
      leftovers: [],
    });
  });

  it("reads bare metal, an Arm model, compressed swap and data on a disk of its own", () => {
    const facts = parseBenchmarkLook(
      output({
        cpuinfo: ["processor\t: 0\nBogoMIPS\t: 50.00"],
        lscpu: ["Architecture: aarch64\nModel name:            Neoverse-N1"],
        arch: ["aarch64"],
        // systemd-detect-virt prints `none` and fails there.
        virt: ["none", 1],
        meminfo: ["MemTotal: 1000 kB\nMemAvailable: 500 kB\nSwapTotal: 400 kB\nSwapFree: 100 kB"],
        swaps: ["Filename Type Size Used Priority\n/dev/zram0 partition 400 300 100"],
        data: ["/dev/nvme1n1 5000 9000\n/srv/data"],
        // A machine without an id of its own.
        serverid: ["", 1],
        // A kernel without pressure figures.
        pressure: ["", 1],
        conntrack: ["", 1],
      }),
    );
    expect(facts).toMatchObject({
      cpu: { model: "Neoverse-N1" },
      arch: "arm64",
      virtualization: "none",
      memory: { swapUsedBytes: 300 * 1024, zram: true },
      disk: {
        freeBytes: 30064771072,
        data: { path: "/srv/data", totalBytes: 9000, freeBytes: 5000 },
      },
    });
    expect(facts.serverId).toBeUndefined();
    expect(facts.pressure).toBeUndefined();
    expect(facts.network.conntrack).toBeUndefined();
  });

  it("reads a server without Docker", () => {
    const facts = parseBenchmarkLook(output({ docker: ["", 127], containers: ["", 1] }));
    expect(facts).toMatchObject({ docker: false, containers: [] });
  });

  it("tells a run at work from what an interrupted one left", () => {
    const runs = "0123456789ab 1766570300\nba9876543210 1766570900\nREADME \n";
    const working = parseBenchmarkLook(output({ runs: [runs], unit: ["active"] }));
    expect(working.running).toEqual({ id: "ba9876543210", ends: 1766570900 });
    expect(working.leftovers).toEqual([{ id: "0123456789ab", ends: 1766570300 }]);
    const after = parseBenchmarkLook(output({ runs: [runs] }));
    expect(after.running).toBeUndefined();
    expect(after.leftovers.map((run) => run.id)).toEqual(["0123456789ab", "ba9876543210"]);
  });

  it("survives output it doesn't know", () => {
    const facts = parseBenchmarkLook("");
    expect(facts).toMatchObject({ cpu: { model: "unknown", cores: 1 }, docker: false, apps: [] });
    expect(facts.arch).toBeUndefined();
  });

  it("takes only a loopback address from a health check", () => {
    expect(healthUrlOf(["CMD-SHELL", "wget -q http://localhost:8080 || exit 1"])).toBe(
      "http://127.0.0.1:8080/",
    );
    expect(healthUrlOf(["CMD", "curl", "http://example.com:80/"])).toBeUndefined();
    expect(healthUrlOf(["CMD", "curl", "http://127.0.0.1:99999/"])).toBeUndefined();
    expect(healthUrlOf(["CMD-SHELL", "wget http://127.0.0.1:80/$(id)"])).toBe(
      "http://127.0.0.1:80/",
    );
    expect(healthUrlOf(null)).toBeUndefined();
  });

  it("puts the container's own port into a check that reads it from the environment", () => {
    const check = [
      "CMD",
      "node",
      "-e",
      "fetch('http://127.0.0.1:'+process.env.PORT+'/up',{}).then(r=>process.exit(r.ok?0:1))",
    ];
    expect(healthUrlOf(check, "8080")).toBe("http://127.0.0.1:8080/up");
    expect(healthUrlOf(["CMD-SHELL", "curl -f http://localhost:${PORT}/up || exit 1"], "81")).toBe(
      "http://127.0.0.1:81/up",
    );
    expect(healthUrlOf(["CMD-SHELL", "exec 3<>/dev/tcp/127.0.0.1/5432"], "81")).toBeUndefined();
    // Without the port, or with a path OpsCrew wouldn't write into a script, there is no address.
    expect(healthUrlOf(check)).toBeUndefined();
    expect(healthUrlOf(check, "80; id")).toBeUndefined();
    expect(
      healthUrlOf(
        ["CMD", "node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/a b')"],
        "80",
      ),
    ).toBeUndefined();
  });

  it("reads no more of a container's environment than its port", () => {
    const format = /^FORMAT=.*$/m.exec(benchmarkLookScript())?.[0] ?? "";
    expect(format.match(/Config\.Env/g)).toHaveLength(1);
    expect(format).toContain('(eq (index $v 0) "PORT")');
    const facts = parseBenchmarkLook(
      output({
        containers: [
          [
            '{"project":"blog","service":"app","benchmark":"","image":"a","memory":0,"health":"healthy","test":["CMD","php","-r","exit(@file_get_contents(\'http://127.0.0.1:\'.getenv(\'PORT\').\'/up\')===false?1:0);"],"port":["3000","8080",null]}',
            '{"project":"bot","service":"app","benchmark":"","image":"a","memory":0,"health":null,"test":["NONE"],"port":[null]}',
          ].join("\n"),
        ],
      }),
    );
    // The last one counts, as in the container.
    expect(facts.containers.map(({ healthUrl, webless }) => [healthUrl, webless])).toEqual([
      ["http://127.0.0.1:8080/up", undefined],
      [undefined, true],
    ]);
  });

  it("counts what the host took", () => {
    expect(stealPercent("cpu 0 0 0 0 0 0 0 0", "cpu 50 0 0 25 0 0 0 25 9 9")).toBe(25);
    expect(stealPercent("cpu 1 0 0 0 0 0 0 0", "cpu 1 0 0 0 0 0 0 0")).toBeUndefined();
    expect(stealPercent("", "cpu0 1")).toBeUndefined();
  });

  it("counts what the host took of the time the CPU was asked for, over several readings", () => {
    // 90 at work and 10 taken; the 900 idle ones (another core's) don't count.
    const one: [string, string] = ["cpu 0 0 0 0 0 0 0 0", "cpu 80 0 10 850 50 0 0 10"];
    expect(busyStealPercent([one])).toBe(10);
    const none: [string, string] = ["cpu 0 0 0 0 0 0 0 0", "cpu 100 0 0 0 0 0 0 0"];
    expect(busyStealPercent([one, none])).toBe(5);
    expect(busyStealPercent([])).toBeUndefined();
    expect(busyStealPercent([["cpu 1 0 0 0 0 0 0 0", "cpu 1 0 0 5 0 0 0 0"]])).toBeUndefined();
    expect(busyStealPercent([["", "cpu0 1"]])).toBeUndefined();
  });

  it("only reads: no redirection to a file, and no command that changes anything", () => {
    const script = benchmarkLookScript();
    expect(script.replaceAll("2>/dev/null", "")).not.toMatch(/>\s*["/$]/);
    expect(script).not.toMatch(
      /\b(rm|mv|cp|mkdir|touch|tee|chmod|sysctl -w|systemctl (?!is-active|list-unit-files))\b/,
    );
  });

  it("never sends the machine's own id, only a hash of it", () => {
    const script = benchmarkLookScript();
    expect(script.match(/machine-id/g)).toHaveLength(2);
    expect(script).toContain("cat /etc/machine-id; } | sha256sum");
  });

  it("says so when the server can't be read", async () => {
    const remote = (exitCode: number, stdout: string) => ({
      host: "x",
      run: async () => ({ stdout, stderr: "", exitCode, timedOut: false }),
    });
    await expect(inspectBenchmark(remote(255, ""))).rejects.toThrow(/could not read the server/);
    await expect(inspectBenchmark(remote(0, output()))).resolves.toMatchObject({ docker: true });
  });
});
