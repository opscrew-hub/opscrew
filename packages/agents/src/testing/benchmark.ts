/**
 * A server that runs a benchmark (feature 106), without a server: it answers the connector's
 * scripts, and its log holds what each tool really printed on GitHub's machine
 * (`benchmark/__fixtures__/outputs`). The internet test's output is made up in its script's shape:
 * a recorded one would hold an address, and no test asks M-Lab.
 */
import { readFileSync } from "node:fs";
import type { BenchmarkPlan, BenchmarkTest } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { type BenchmarkReport, BenchmarkReportSchema, RunNoteSchema } from "../benchmark/report";

type Steps = Record<string, string>;
const RECORDED: Record<string, Steps> & { service: Record<string, Steps> } = JSON.parse(
  readFileSync(new URL("../benchmark/__fixtures__/outputs/tests.json", import.meta.url), "utf8"),
);

/** What the tools of `test` printed, by step. */
export function recordedOutputs(test: BenchmarkTest): Steps {
  if (test.kind === "service") return RECORDED.service[test.service] ?? {};
  if (test.kind === "internet") {
    return {
      run: JSON.stringify({
        download: { mbps: 941.2, minRttMs: 4.1, sentBytes: 1_176_500_000, resentBytes: 2_353_000 },
        upload: { mbps: 612.7 },
      }),
    };
  }
  const steps = RECORDED[test.kind] ?? {};
  const wanted = Object.entries(steps).filter(
    ([step]) =>
      !(test.kind === "memory" && test.threads.length === 1 && step.endsWith("-all")) &&
      !(test.kind === "game" && !test.busy && step === "busy"),
  );
  return Object.fromEntries(wanted);
}

/** 2026-12-24 12:00 UTC, when the fake server's runs start. */
export const BENCHMARK_START = Date.UTC(2026, 11, 24, 12) / 1000;

const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** The log of a run of `plan` that goes well. */
export function benchmarkLog(plan: BenchmarkPlan, note?: string): string[] {
  let at = BENCHMARK_START;
  let cpu = 0;
  // Around each CPU test: 980 at work, 20 taken by the host, and another core that did nothing.
  const steal = (test: BenchmarkTest, end: number) => {
    if (test.kind !== "cpu") return [];
    cpu += end;
    return [
      line(`steal cpu  ${1000 + cpu * 980} 0 500 ${80000 + cpu * 900} 100 0 50 ${200 + cpu * 20}`),
    ];
  };
  const line = (text: string, seconds = 0) => {
    at += seconds;
    return `${at} ${text}`;
  };
  return [
    line("start"),
    ...(note === undefined ? [] : [line(`note ${base64(note)}`)]),
    line("udp 17"),
    line("tools sysbench fio openssl python3 curl oha", 10),
    ...plan.tests.flatMap((test) => [
      line(`begin ${test.id}`, 3),
      ...steal(test, 0),
      ...Object.entries(recordedOutputs(test)).flatMap(([step, output]) =>
        [1, 2, 3].map((run) => line(`result ${test.id} ${step} ${run} ${base64(output)}`, 2)),
      ),
      ...steal(test, 1),
      line(`end ${test.id}`),
    ]),
    line("udp 20", 3),
    line("measured", 1),
    line("cleaned", 2),
    line("done"),
  ];
}

const LOOK: Record<string, string> = {
  serverid: "00112233445566778899aabbccddeeff",
  cpuinfo: "processor\t: 0\nmodel name\t: AMD EPYC-Rome Processor\nprocessor\t: 1\n",
  nproc: "2",
  arch: "x86_64",
  virt: "kvm",
  meminfo:
    "MemTotal:        3911244 kB\nMemAvailable:    2811088 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB",
  swaps: "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority",
  disk: "/dev/sda1 30064771072 80000000000",
  data: "/dev/sda1 30064771072 80000000000\n/srv/data",
  loadavg: "0.42 0.30 0.20 1/250 12345",
  stat: "cpu  1000 0 500 80000 100 0 50 200 0 0\ncpu  1010 0 510 80160 100 0 50 200 0 0",
  snmp: "Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors\nUdp: 1000 3 17 900 17",
  netstat: "TcpExt: SyncookiesSent ListenOverflows ListenDrops\nTcpExt: 0 0 0",
  conntrack: "120\n65536",
  systemd: "",
  aptget: "/usr/bin/apt-get",
  docker: "28.3.0",
  containers: "",
  apps: "",
  games: "",
  runs: "",
  unit: "inactive",
};

/** One server, whatever its address: `remote` is what `services.remote` takes. */
export class BenchmarkTestServer {
  /** Changes to what the look reads, by its section. */
  look: Record<string, string> = {};
  /** The names of the scripts that ran, and what the start was given. */
  readonly calls: string[] = [];
  /** The log of each run that waits there, by its id. */
  readonly logs = new Map<string, string[]>();
  /** The run at work, and how much of its log is written. */
  working: { run: string; written: number; ends: number } | undefined;
  /** What the start says instead of starting: its last line and exit code. */
  refuses: { line: string; exitCode: number } | undefined;
  /** The start's answer is lost, and its cleanup comes once the log has this line. */
  cutStart: RegExp | undefined;
  /** The ids that ran before and whose report is gone. */
  readonly usedIds = new Set<string>();
  /** Which start each run is of. */
  private readonly marks = new Map<string, string>();
  /** No command sees the run at work, though its log isn't at its end. */
  gone = false;
  /** This many of the next calls fail, as when the connection is gone. */
  silent = 0;
  /** SSH doesn't get there at all, not even to look. */
  closed = false;
  /** What stays behind, as `left <what>`. */
  left: string[] = [];
  /** The images on it; a root call through Docker brings the one it runs in. */
  readonly images = new Set<string>();
  /** The login can't remove an image just now. */
  keepsImages = false;
  /** The image the run at work brought, which its own end removes when nothing uses it. */
  private brought = "";
  /** Changes the log a run will write. */
  change: (log: string[]) => string[] = (log) => log;
  /** Runs before each reading of the log. */
  onRead: () => void = () => {};

  constructor(private readonly privilege: "docker" | "sudo" | "root" = "docker") {}

  readonly remote = (host: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      const text = `${command}\n${options?.input ?? ""}`;
      // The start gets the runner's own script (`benchmark-run`) as its input.
      const name =
        [...text.matchAll(/opscrew-host: ([a-z-]+)/g)]
          .map((match) => match[1] ?? "")
          .find((script) => script !== "benchmark-run") ?? "other";
      const answer = (stdout: string, exitCode = 0) => ({
        exitCode,
        stdout: `${stdout}\n`,
        stderr: "",
        timedOut: false,
      });
      if (this.closed) {
        return { ...answer(""), exitCode: 255, stderr: `ssh: connect to host ${host} port 22` };
      }
      if (name === "privilege") return answer(this.privilege);
      const value = (key: string) =>
        new RegExp(`^${key}='?\\\\?'?'?([^'\\\\\\n]*)`, "m").exec(text)?.[1] ?? "";
      if (name === "benchmark-image") {
        return answer(this.images.has(value("IMAGE")) ? "there" : "missing");
      }
      if (name === "benchmark-image-drop") {
        if (this.silent > 0 || this.keepsImages) return answer("", 255);
        this.images.delete(value("IMAGE"));
        return answer("gone");
      }
      const root = /--pid=host .* (\S+) nsenter /.exec(command)?.[1];
      if (root !== undefined) this.images.add(root);
      this.calls.push(name);
      if (this.silent > 0) {
        this.silent -= 1;
        return { ...answer(""), exitCode: 255, stderr: `ssh: connect to host ${host} port 22` };
      }
      switch (name) {
        case "benchmark-look":
          return answer(this.lookOutput());
        case "benchmark-start":
          this.brought = value("ROOT_IMAGE");
          return this.start(text, value("RUN"), value("MARK"), answer);
        case "benchmark-read":
          return answer(this.read(/\/([0-9a-f]{12})\/log/.exec(text)?.[1] ?? "", value("FROM")));
        case "benchmark-running":
          return answer(
            this.working === undefined || this.gone
              ? ""
              : `running ${this.working.run} ${this.working.ends}`,
          );
        case "benchmark-stop":
          return answer(this.stop(value("ONLY"), value("FORGET"), value("UNDO")));
        default:
          return answer("");
      }
    },
  });

  private lookOutput(): string {
    return Object.entries({ ...LOOK, ...this.look })
      .map(([name, text]) => `@@opscrew-section ${name}\n${text}\n@@opscrew-exit 0`)
      .join("\n");
  }

  private start<T>(
    text: string,
    run: string,
    mark: string,
    answer: (stdout: string, exitCode?: number) => T,
  ): T {
    if (this.refuses !== undefined) return answer(this.refuses.line, this.refuses.exitCode);
    const note = Buffer.from(/note ([A-Za-z0-9+/=]{20,})/.exec(text)?.[1] ?? "", "base64");
    const { plan } = RunNoteSchema.parse(JSON.parse(note.toString("utf8")));
    this.logs.set(run, this.change(benchmarkLog(plan, note.toString("utf8"))));
    this.working = { run, written: 1, ends: BENCHMARK_START + plan.totalSeconds };
    this.marks.set(run, mark);
    const { cutStart } = this;
    if (cutStart !== undefined) {
      const log = this.logs.get(run) ?? [];
      this.working.written = log.findIndex((line) => cutStart.test(line)) + 1;
      return answer("", 255);
    }
    return answer(`${BENCHMARK_START} start`);
  }

  private read(run: string, from: string): string {
    this.onRead();
    const log = this.logs.get(run);
    if (log === undefined) return "@@gone";
    const { working } = this;
    if (working?.run === run) {
      const next = log.findIndex(
        (line, n) => n >= working.written && / (end|done|stopped|tools)( |$)/.test(line),
      );
      working.written = next === -1 ? log.length : next + 1;
      if (working.written === log.length) {
        this.working = undefined;
        this.images.delete(this.brought);
        this.brought = "";
      }
    }
    const written = this.working?.run === run ? this.working.written : log.length;
    // Nothing is at work and nothing new is there: the run ended without its last line.
    if (this.working === undefined && Number(from) > log.length) return "@@dead\n@@log\n@@end";
    return ["@@log", ...log.slice(Number(from) - 1, written), "@@end"].join("\n");
  }

  private stop(only: string, forgotten: string, undo: string): string {
    const { working } = this;
    const lines: string[] = [];
    let forget = forgotten;
    // A start that was cut off is undone only while none of its tests has begun.
    if (undo !== "") {
      const before = !this.logs.has(only) && this.usedIds.has(only);
      const mine = this.marks.get(only) === undo;
      const log = (this.logs.get(only) ?? []).slice(0, working?.written);
      if (before) lines.push("used");
      else if (!mine || !log.some((line) => / begin /.test(line))) lines.push("undone");
      if (mine && lines.length > 0) forget = only;
      if (!mine && working?.run === only) {
        return ["undone", `running ${only} ${working.ends}`, "other"].join("\n");
      }
    }
    if (working !== undefined && only !== "" && only !== working.run) {
      return `running ${working.run} ${working.ends}\nother`;
    }
    if (working !== undefined) {
      const at = BENCHMARK_START + 60;
      const log = (this.logs.get(working.run) ?? []).slice(0, working.written);
      this.logs.set(working.run, [...log, `${at} stopped asked`, `${at} cleaned`, `${at} done`]);
      this.working = undefined;
      // The stop itself runs in the image, so the run's end can't remove it.
      if (this.images.has(this.brought)) lines.push("root-image");
      this.brought = "";
      lines.push(...this.left, "removed");
    } else lines.push(...this.left, this.left.length > 0 ? "removed" : "nothing");
    if (forget !== "") this.logs.delete(forget);
    return lines.join("\n");
  }
}

/** A report of {@link BenchmarkTestServer}'s hardware with these figures (value, or low to high). */
export function benchmarkReport(
  figures: Record<string, number | [number, number, number]>,
  overrides: Partial<BenchmarkReport> = {},
): BenchmarkReport {
  const at = new Date(BENCHMARK_START * 1000).toISOString();
  return BenchmarkReportSchema.parse({
    kind: "opscrew-benchmark-report",
    schemaVersion: 1,
    cliVersion: "0.0.0-test",
    runId: "0123456789ab",
    app: "shop",
    environment: "prod",
    serverId: LOOK.serverid,
    server: "app",
    hardware: {
      cpu: "AMD EPYC-Rome Processor",
      cores: 2,
      memoryMb: 3819,
      arch: "amd64",
      virtualization: "kvm",
    },
    planHash: "0".repeat(64),
    startedAt: at,
    endedAt: at,
    outcome: "completed",
    reason: null,
    figures: Object.entries(figures).map(([id, given]) => {
      const [low, value, high] = typeof given === "number" ? [given, given, given] : given;
      return {
        id,
        test: id.split(".")[0],
        title: `Test: ${id}`,
        value,
        unit: "per second",
        higherIsBetter: true,
        low,
        high,
        runs: 3,
        meaning: "What it means.",
        verdict: null,
        comparableWith: "0123456789abcdef",
      };
    }),
    skipped: [],
    stealPercent: 0,
    udpErrors: 0,
    internet: { measured: false, message: "Not measured." },
    cleanup: { complete: true, left: [] },
    ...overrides,
  });
}
