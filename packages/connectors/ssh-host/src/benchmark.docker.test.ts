/**
 * The benchmark on a real server (feature 106: SC-10601, SC-10602, FR-10606 to FR-10608): GitHub's
 * own Ubuntu machine, which has systemd and Docker and is thrown away afterwards. Each case ends a
 * run in another way, then checks that the server has what it had before: its packages, containers,
 * images, volumes, networks, units and files, and the data of a database that runs there.
 *
 * It runs only with OPSCREW_DOCKER_TESTS=1 on GitHub's machine (or with OPSCREW_BENCHMARK_HOST=1
 * on another one that may be used up), as it makes folders in /srv and a user.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BenchmarkEvent,
  dropRootImage,
  readBenchmark,
  rootImageMissing,
  startBenchmark,
  stopBenchmark,
} from "./benchmark";
import { BENCHMARK_IDS_FILE, inspectBenchmark } from "./benchmark-look";
import { type BenchmarkPlan, BenchmarkPlanSchema, benchmarkPlanHash } from "./benchmark-plan";
import { packagesFor } from "./benchmark-script";

const DEBIAN =
  "debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c";
const POSTGRES =
  "postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb";
const NODE =
  "node:24-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53";
/** The image a login without sudo becomes root in, as the edge's is on a server OpsCrew made. */
const BUSYBOX =
  "busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4";
/** The edge's image, which the login becomes root in; a new server doesn't have it yet. */
const CADDY =
  "caddy:2.11.7-alpine@sha256:eb4d35b7452d1ab6171fbdbe8d9275b2301dad6dad92115d91e19fb9b24d510f";
const OHA = {
  name: "oha" as const,
  version: "1.17.0",
  url: "https://github.com/hatoo/oha/releases/download/v1.17.0/oha-linux-amd64",
  sha256: "85c6eb98066b8c8bd513b2dd96fafd8f9863249ea653606bae1ca2e3a75c43d2",
};

const sh = (command: string, input?: string) => {
  const done = spawnSync("sh", ["-c", command], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  return { code: done.status ?? 1, out: done.stdout, err: done.stderr };
};
const must = (command: string): string => {
  const done = sh(command);
  if (done.code !== 0) throw new Error(`${command}: ${done.err}${done.out}`);
  return done.out.trim();
};

const skipReason =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run"
    : process.env.GITHUB_ACTIONS !== "true" && process.env.OPSCREW_BENCHMARK_HOST !== "1"
      ? "it needs a machine that may be used up (GitHub's, or OPSCREW_BENCHMARK_HOST=1)"
      : !existsSync("/run/systemd/system") || sh("sudo -n true && docker info").code !== 0
        ? "it needs systemd, Docker and sudo without a password"
        : undefined;
if (skipReason)
  console.warn(`[connector-ssh-host] skipping the benchmark on a server: ${skipReason}`);

/** This machine as the server; `login` runs every command as another user. */
class Server implements RemoteExec {
  readonly host = "this machine";
  /** The command at work, for a connection that is cut. */
  current: ChildProcess | undefined;
  constructor(private readonly login?: string) {}
  run(command: string, options: RemoteRunOptions = {}) {
    const [file, args] = this.login
      ? ["sudo", ["-n", "-u", this.login, "sh", "-c", command]]
      : ["sh", ["-c", command]];
    return new Promise<Awaited<ReturnType<RemoteExec["run"]>>>((resolve) => {
      const child = spawn(file as string, args as string[], { stdio: "pipe" });
      this.current = child;
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs ?? 600_000);
      child.stdout.on("data", (data) => {
        stdout += data;
      });
      child.stderr.on("data", (data) => {
        stderr += data;
      });
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 255, stdout, stderr, timedOut });
      });
    });
  }
}

const id = () =>
  Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const COMMON = { seconds: 10, memoryMb: 128, writesMb: 0 };
const RUNS = { runSeconds: 1, repeat: 2 };
type Tests = BenchmarkPlan["tests"];
const CPU: Tests = [{ kind: "cpu", id: "cpu-one", ...COMMON, ...RUNS, threads: 1 }];
/** Several tests long enough for a case to interrupt. */
const LONG: Tests = [
  { kind: "cpu", id: "cpu-one", ...COMMON, runSeconds: 30, repeat: 3, threads: 1 },
];

/** A throwaway PostgreSQL of the image the app has, with `script` as the load on it. */
const postgres = (
  script: string,
  inside: "service" | "tools" = "service",
  image = POSTGRES,
): Tests => [
  {
    kind: "service",
    id: "service-db",
    ...COMMON,
    memoryMb: 512,
    service: "postgres",
    server: {
      image,
      hostname: "db",
      environment: {
        POSTGRES_USER: "app",
        POSTGRES_DB: "app",
        POSTGRES_PASSWORD: "@@password@@",
      },
      files: [],
      dataDirs: ["/var/lib/postgresql/data"],
      ownUser: false,
      capabilities: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"],
      memoryMb: 512,
    },
    secrets: [{ name: "password", format: "hex32" }],
    ready: ["pg_isready", "-h", "127.0.0.1", "-U", "app", "-d", "app"],
    readySeconds: 90,
    steps: [
      {
        id: "load",
        in: inside,
        script,
        limitSeconds: 60,
        repeat: 1,
        measures: true,
        memoryMb: 3000,
      },
    ],
  },
];

const everything: Tests = [
  { kind: "cpu", id: "cpu-one", ...COMMON, ...RUNS, threads: 1 },
  {
    kind: "memory",
    id: "memory",
    ...COMMON,
    memoryMb: 256,
    ...RUNS,
    threads: [1, 2],
    blockMb: 128,
  },
  { kind: "disk", id: "disk", ...COMMON, ...RUNS, fileMb: 256, ioMb: 64, syncMb: 8 },
  { kind: "tls", id: "tls", ...COMMON, ...RUNS },
  { kind: "wake", id: "wake", ...COMMON, ...RUNS },
  {
    kind: "web",
    id: "web-shop",
    ...COMMON,
    ...RUNS,
    container: { project: "shop", service: "app" },
    url: "http://127.0.0.1:3000/healthz",
    ratePerSecond: 20,
  },
  {
    kind: "game",
    id: "game-shop",
    ...COMMON,
    ...RUNS,
    app: "shop",
    container: { project: "shop", service: "app" },
    protocol: "a2s",
    port: 27015,
    busy: true,
  },
  { kind: "sqlite", id: "sqlite", ...COMMON, ...RUNS },
  ...postgres("pgbench -i -q -s 2 -U app app 2>&1 && pgbench -S -T 2 -c 4 -U app app"),
];

function planOf(tests: Tests, change: Partial<BenchmarkPlan> = {}): BenchmarkPlan {
  return BenchmarkPlanSchema.parse({
    kind: "benchmark",
    version: 1,
    server: {
      id: null,
      name: "app",
      model: "GitHub",
      cores: 2,
      memoryMb: 8192,
      arch: "amd64",
      virtualization: "kvm",
    },
    app: "shop",
    environment: "prod",
    slower: ["shop"],
    mode: "docker",
    tools: {
      image: DEBIAN,
      packages: packagesFor(tests),
      downloads: tests.some((test) => test.kind === "web") ? [OHA] : [],
      seconds: 60,
    },
    apps: ["shop"],
    units: [],
    limits: { minAvailableMb: 200, minFreeDiskMb: 2048, maxMemoryPressure: 50 },
    totalSeconds: 300,
    maxSeconds: 1200,
    tests,
    ...change,
  });
}

/** Which start a run is of, and the one of another job. */
const MARK = "0a1b2c3d4e5f";
const OTHER_MARK = "f5e4d3c2b1a0";

/** What the server has: what a run may not change. */
function inventory(): Record<string, string[]> {
  const lines = (command: string) =>
    must(command)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .sort();
  return {
    packages: lines("dpkg-query -W"),
    containers: lines("docker ps -a --no-trunc --format '{{.ID}} {{.Names}}'"),
    running: lines("docker ps --no-trunc --format '{{.ID}} {{.Names}}'"),
    images: lines(
      "docker images -a --digests --no-trunc --format '{{.ID}} {{.Repository}} {{.Tag}} {{.Digest}}'",
    ),
    volumes: lines("docker volume ls --format '{{.Name}}'"),
    networks: lines("docker network ls --no-trunc --format '{{.ID}} {{.Name}}'"),
    // Only units a run could have made: the machine's own timers come and go.
    units: lines(
      "systemctl list-units --all --plain --no-legend | awk '{print $1}' | grep -i -e opscrew -e '^run-' | grep -v -e netns -e run-user || true",
    ),
    places: lines(
      "sudo -n find /etc /var/lib /srv /opt /run /tmp /root -maxdepth 1 | grep -v -e '/tmp/' -e 'systemd-private' || true",
    ),
    database: lines(
      `docker exec bench-shop-db psql -XAt -U app app -c "select count(*), sum(n), md5(string_agg(t, ',' order by n)) from kept" -c "select pg_snapshot_xmax(pg_current_snapshot())"`,
    ),
    files: lines("sudo -n find /srv/apps -printf '%p %y %s %U %m %T@\\n'"),
  };
}

/** Files that changed since `marker`, a deleted one by its folder; the machine's own work aside. */
function changedSince(marker: string): string[] {
  const own = [
    "^/var/lib$",
    "^/tmp$",
    // A run may make its folder beside the apps' data, and removes it again.
    "^/srv(/data)?$",
    // The log of GitHub's own agent on the machine.
    "^/opt/hca/",
    "^/var/lib/(docker|containerd|containers|waagent|systemd|private|dhcp|logrotate|NetworkManager|chrony|apt/daily|update-notifier|ubuntu-advantage|snapd|cloud|walinuxagent|command-not-found|plocate|php|dpkg/lock|sudo)(/|$)",
    "^/tmp/(opscrew-|runc-process|vitest|node-|tsx-|clr-|runner|\\.)",
    marker,
  ];
  return must(
    `sudo -n find /etc /usr /var/lib /tmp /srv /opt /root -xdev -cnewer ${marker} 2>/dev/null || true`,
  )
    .split("\n")
    .filter((path) => path !== "" && !own.some((pattern) => new RegExp(pattern).test(path)));
}

describe.skipIf(skipReason !== undefined)("a benchmark on a server", () => {
  const server = new Server();
  const marker = "/tmp/opscrew-benchmark-marker";
  let before: Record<string, string[]>;

  /** Every way a run can end leaves the server as it was. */
  const expectAsBefore = () => {
    const now = inventory();
    for (const [name, list] of Object.entries(before)) expect(now[name], name).toEqual(list);
    expect(changedSince(marker)).toEqual([]);
  };
  const start = async (tests: Tests, change: Partial<BenchmarkPlan> = {}, on = server) => {
    const plan = planOf(tests, change);
    const run = id();
    const result = await startBenchmark(on, {
      plan,
      run,
      mark: MARK,
      approvedHash: benchmarkPlanHash(plan),
      rootImage: BUSYBOX,
    });
    return { run, result };
  };
  const follow = async (run: string, on = server): Promise<BenchmarkEvent[]> => {
    const events: BenchmarkEvent[] = [];
    let from = 1;
    for (;;) {
      const reading = await readBenchmark(on, run, from);
      events.push(...reading.events);
      from = reading.next;
      if (reading.state !== "working") return events;
    }
  };
  const until = async (what: string, test: () => boolean, seconds = 120) => {
    const end = Date.now() + seconds * 1000;
    while (!test()) {
      if (Date.now() > end) {
        throw new Error(
          `${what} did not happen: ${sh("sudo -n sh -c 'tail -n 3 /run/opscrew-benchmark/*/log; journalctl -u opscrew-benchmark -n 30 --no-pager'").out}`,
        );
      }
      await pause(300);
    }
  };
  // Its own removal is part of the unit, which is `deactivating` meanwhile.
  const working = () =>
    !/^(inactive|failed)$/.test(
      must("systemctl show -p ActiveState --value opscrew-benchmark").trim(),
    );
  const runs = (part: string) =>
    sh(`docker ps -q --filter label=opscrew.benchmark --filter name=${part}`).out.trim() !== "";

  beforeAll(async () => {
    for (const image of [POSTGRES, NODE, BUSYBOX]) must(`docker pull -q ${image}`);
    // GitHub's machine has some Debian images already; the tools' own has to be the run's to bring.
    sh(`docker image rm -f ${DEBIAN}`);
    must(
      "sudo -n mkdir -p /srv/apps/shop/.snapshots /srv/data && sudo -n sh -c 'echo keep > /srv/apps/shop/compose.yaml'",
    );
    must("id bench-deploy > /dev/null 2>&1 || sudo -n useradd -m -G docker bench-deploy");
    // As the setup leaves it: the first deploy makes the start lock, and there was none yet.
    must("sudo -n chown -R bench-deploy:bench-deploy /srv/apps/shop");
    must(
      `docker run -d --name bench-shop-db --label com.docker.compose.project=shop --label com.docker.compose.service=db -e POSTGRES_USER=app -e POSTGRES_DB=app -e POSTGRES_HOST_AUTH_METHOD=trust --health-cmd 'pg_isready -h 127.0.0.1 -U app' --health-interval 1s ${POSTGRES} -c autovacuum=off`,
    );
    const app = `
      require("node:http").createServer((q, a) => a.end("ok")).listen(3000);
      const game = require("node:dgram").createSocket("udp4");
      game.on("message", (m, r) => game.send(m.length === 25
        ? Buffer.from([255, 255, 255, 255, 0x41, 1, 2, 3, 4])
        : Buffer.concat([Buffer.from([255, 255, 255, 255, 0x49, 17]), Buffer.from("name\\0map\\0")]), r.port, r.address));
      game.bind(27015);`;
    const run = spawnSync(
      "docker",
      [
        "run",
        "-d",
        "--name",
        "bench-shop-app",
        "--label",
        "com.docker.compose.project=shop",
        "--label",
        "com.docker.compose.service=app",
        "--health-cmd",
        "wget -q -O- http://127.0.0.1:3000/healthz",
        "--health-interval",
        "1s",
        "--health-retries",
        "1",
        NODE,
        "node",
        "-e",
        app,
      ],
      { encoding: "utf8" },
    );
    if (run.status !== 0) throw new Error(run.stderr);
    // Names like the run's own, which are not its own.
    must("docker volume create opscrew-benchmark-kept");
    must(
      `docker create --name opscrew-benchmark-kept-server --label opscrew.other=1 ${BUSYBOX} true`,
    );
    must("sudo -n mkdir -p /srv/data/.opscrew-benchmark-kept");
    await until(
      "the database",
      () => sh("docker exec bench-shop-db pg_isready -h 127.0.0.1 -U app").code === 0,
    );
    must(
      `docker exec bench-shop-db psql -qXAt -U app app -c "create table kept as select n, 'row ' || n as t from generate_series(1, 1000) n"`,
    );
    await until(
      "the app's health",
      () => sh("docker ps --filter health=healthy -q | wc -l").out.trim() === "2",
    );
    must("command -v fio cyclictest sysbench; true");
    await pause(1500);
    must(`touch ${marker}`);
    before = inventory();
  }, 600_000);

  afterAll(async () => {
    await stopBenchmark(server);
    sh(
      "docker rm -fv bench-shop-db bench-shop-app opscrew-benchmark-kept-server; docker volume rm opscrew-benchmark-kept",
    );
    sh(
      `sudo -n rm -rf /srv/apps/shop /srv/data/.opscrew-benchmark-kept; sudo -n userdel -r bench-deploy; rm -f ${marker}`,
    );
  }, 600_000);

  it("measures everything, then leaves the server as it was", async () => {
    const facts = await inspectBenchmark(server);
    console.log(JSON.stringify(facts));
    expect(facts).toMatchObject({ docker: true, systemd: true, apps: ["shop"], leftovers: [] });
    expect(facts.containers.find((c) => c.service === "app")?.healthUrl).toBe(
      "http://127.0.0.1:3000/healthz",
    );
    const began = Date.now();
    expect(sh("sudo -n test -e /srv/apps/shop/.start.lock").code).not.toBe(0);
    const { run, result } = await start(everything);
    expect(result).toEqual({ started: true });
    // The app's own start lock is held, so no deploy or timer touches it meanwhile, not even the
    // first one, which finds the lock it would make itself.
    expect(must("sudo -n stat -c '%U %s %F' /srv/apps/shop/.start.lock")).toBe(
      "bench-deploy 0 regular empty file",
    );
    expect(
      sh("sudo -n -u bench-deploy sh -c 'exec 7> /srv/apps/shop/.start.lock; flock -n 7'").code,
    ).not.toBe(0);
    expect(sh("sudo -n flock -n /srv/apps/shop/.start.lock true").code).not.toBe(0);
    // A second one refuses, and says until when.
    const second = await start(CPU);
    expect(second.result).toMatchObject({ started: false, refusal: { why: "running", run } });
    expect((await inspectBenchmark(server)).running?.id).toBe(run);
    const events = await follow(run);
    for (const event of events) console.log(JSON.stringify(event).slice(0, 6000));
    console.log(`the run took ${Math.round((Date.now() - began) / 1000)} s`);
    expect(
      events.filter((event) => ["failed", "skipped", "stopped", "left"].includes(event.event)),
    ).toEqual([]);
    for (const test of everything) {
      expect(
        events.some((event) => event.event === "result" && event.test === test.id),
        test.id,
      ).toBe(true);
    }
    // While its report waits in memory, with its timer, nothing else is still there.
    await until("the unit's end", () => !working());
    expect(sh("sudo -n flock -n /srv/apps/shop/.start.lock true").code).toBe(0);
    expect(existsSync("/var/lib/opscrew-benchmark")).toBe(false);
    expect(must("systemctl list-units --all --plain --no-legend 'opscrew-*'")).toMatch(
      new RegExp(`^opscrew-benchmark-report-${run}\\.timer\\s`, "m"),
    );
    expect(must(`stat -c %a /run/opscrew-benchmark/${run}`)).toBe("711");
    // Another command can fetch it again, by the run's id, and the id works for one run.
    expect((await readBenchmark(server, run, 1)).state).toBe("ended");
    expect(
      await startBenchmark(server, {
        plan: planOf(CPU),
        run,
        approvedHash: benchmarkPlanHash(planOf(CPU)),
      }),
    ).toEqual({ started: false, refusal: { why: "used", report: true } });
    // The cleanup of a start that was cut off is not this run's, which was through before.
    for (const [undo, undone] of [
      [OTHER_MARK, true],
      [MARK, undefined],
    ] as const) {
      expect((await stopBenchmark(server, { run, undo })).undone).toBe(undone);
      expect((await readBenchmark(server, run, 1)).state).toBe("ended");
    }
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({
      found: false,
      clean: true,
    });
    // It stays used without its report, by the one file that stays, in memory: the last runs' ids.
    const late = await stopBenchmark(server, { run, undo: MARK });
    expect([late.undone, late.used]).toEqual([undefined, true]);
    expect(
      await startBenchmark(server, {
        plan: planOf(CPU),
        run,
        approvedHash: benchmarkPlanHash(planOf(CPU)),
      }),
    ).toEqual({ started: false, refusal: { why: "used", report: false } });
    expect(must(`sudo -n cat ${BENCHMARK_IDS_FILE}`).trim()).toBe(run);
    expect(must(`sudo -n stat -c '%U %a %F' ${BENCHMARK_IDS_FILE}`)).toBe("root 600 regular file");
    before.places = [...(before.places ?? []), BENCHMARK_IDS_FILE].sort();
    // The empty lock is all that stays: another deploy may wait at it already.
    before.files = inventory().files ?? [];
    expect(changedSince(marker)).toEqual(["/srv/apps/shop", "/srv/apps/shop/.start.lock"]);
    must(`touch ${marker}`);
    expectAsBefore();
    expect((await readBenchmark(server, run, 1)).state).toBe("gone");
    expect(await stopBenchmark(server)).toMatchObject({ found: false, clean: true });
  }, 900_000);

  it("goes on after a test that fails, and removes that too", async () => {
    // From here on the tools' image is the server's own and has to stay, so Docker Hub isn't asked
    // for it in every case.
    must(`docker pull -q ${DEBIAN}`);
    must(`touch ${marker}`);
    before = inventory();
    const { run } = await start([...postgres("echo no >&2; exit 7"), ...CPU]);
    const events = await follow(run);
    expect(events.find((event) => event.event === "failed")).toMatchObject({
      test: "service-db",
      code: 7,
      error: "no\n",
    });
    expect(events.some((event) => event.event === "result" && event.test === "cpu-one")).toBe(true);
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({
      found: false,
      clean: true,
    });
    expectAsBefore();
  }, 600_000);

  it("removes itself when nobody comes back after the connection was cut", async () => {
    // The connection drops while the results are read, and nobody asks again for a while.
    const { run } = await start([...CPU, ...postgres("pgbench -i -q -U app app")]);
    // That it began is told at once, not only once its tools are there.
    const began = Date.now();
    const first = await readBenchmark(server, run, 1);
    expect(first.state).toBe("working");
    expect(first.events.map(({ event }) => event)).toContain("start");
    expect(Date.now() - began).toBeLessThan(10_000);
    void readBenchmark(server, run, first.next).catch(() => {});
    await pause(2000);
    server.current?.kill("SIGKILL");
    await until("the run's end", () => !working(), 400);
    expect(existsSync("/var/lib/opscrew-benchmark")).toBe(false);
    // The timer's own command, without the day's wait.
    must(`sudo -n systemctl start opscrew-benchmark-report-${run}.service`);
    await until("the report's end", () => !existsSync("/run/opscrew-benchmark"), 20);
    sh(`sudo -n systemctl stop opscrew-benchmark-report-${run}.timer`);
    expectAsBefore();
  }, 600_000);

  it("leaves nothing when the connection drops during the start", async () => {
    for (const wait of [150, 700, 1500]) {
      const starting = start(LONG).catch(() => {});
      await pause(wait);
      server.current?.kill("SIGKILL");
      await starting;
      expect(await stopBenchmark(server)).toMatchObject({ clean: true });
      // One that had begun has a report, which waits its day.
      const waiting = sh("sudo -n ls /run/opscrew-benchmark").out.trim().split("\n");
      for (const run of waiting.filter((name) => name !== "")) {
        expect(await stopBenchmark(server, { forget: run })).toMatchObject({ clean: true });
      }
    }
    expectAsBefore();
  }, 600_000);

  it("lets a start that was cut off be repeated, and keeps only the last ids", async () => {
    // As many as there may be, and one more.
    const ids = Array.from({ length: 51 }, (_, n) => n.toString(16).padStart(12, "0"));
    must(`printf '%s\\n' ${ids.join(" ")} | sudo -n tee ${BENCHMARK_IDS_FILE} > /dev/null`);
    const kept = () => must(`sudo -n cat ${BENCHMARK_IDS_FILE}`).trim().split("\n");
    const { run } = await start(LONG);
    expect(kept()).toEqual([...ids.slice(2), run]);
    // Another job's start with the same id was cut off: this run isn't that one's to stop.
    expect(await stopBenchmark(server, { run, undo: OTHER_MARK })).toMatchObject({
      other: { run },
      undone: true,
    });
    expect(working()).toBe(true);
    expect(await stopBenchmark(server, { run, undo: MARK })).toMatchObject({
      found: true,
      clean: true,
      undone: true,
    });
    expect(kept()).toEqual(ids.slice(2));
    expect((await readBenchmark(server, run, 1)).state).toBe("gone");
    const plan = planOf(LONG);
    expect(
      await startBenchmark(server, { plan, run, approvedHash: benchmarkPlanHash(plan) }),
    ).toEqual({ started: true });
    // One that is stopped on purpose is used.
    await stopBenchmark(server, { run });
    await stopBenchmark(server, { forget: run });
    expect(kept()).toEqual([...ids.slice(2), run]);
    expectAsBefore();
  }, 600_000);

  it("frees no id once a test has begun, however late the cleanup of its start comes", async () => {
    const { run } = await start(LONG);
    const began = async () =>
      (await readBenchmark(server, run, 1)).events.some(({ event }) => event === "begin");
    for (let n = 0; n < 200 && !(await began()); n++) await pause(300);
    expect(await began()).toBe(true);
    const removal = await stopBenchmark(server, { run, undo: MARK });
    expect(removal).toMatchObject({ found: true, clean: true });
    expect(removal.undone).toBeUndefined();
    const { events, state } = await readBenchmark(server, run, 1);
    expect(state).toBe("ended");
    expect(events.find((event) => event.event === "stopped")).toMatchObject({ why: "asked" });
    await stopBenchmark(server, { forget: run });
    const plan = planOf(LONG);
    expect(
      await startBenchmark(server, { plan, run, approvedHash: benchmarkPlanHash(plan) }),
    ).toEqual({ started: false, refusal: { why: "used", report: false } });
    expectAsBefore();
  }, 600_000);

  it("measures nothing when its id can't be recorded, and keeps the earlier ones", async () => {
    const ids = must(`sudo -n cat ${BENCHMARK_IDS_FILE}`);
    // Where the new list is written first, as if there were no room for it.
    must(`sudo -n mkdir ${BENCHMARK_IDS_FILE}.new`);
    const { run } = await start(CPU);
    const events = await follow(run);
    expect(events.find((event) => event.event === "stopped")).toMatchObject({ why: "ids" });
    expect(events.some(({ event }) => event === "start" || event === "begin")).toBe(false);
    expect(events.some(({ event }) => event === "cleaned")).toBe(true);
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({ clean: true });
    must(`sudo -n rmdir ${BENCHMARK_IDS_FILE}.new`);
    expect(must(`sudo -n cat ${BENCHMARK_IDS_FILE}`)).toBe(ids);
    expectAsBefore();
  }, 600_000);

  it("stops when asked, in the middle of a throwaway database", async () => {
    const { run } = await start(postgres("sleep 50"));
    await until("the database's load", () => runs("server"));
    await pause(4000);
    // Asked for another run's id, it leaves this one alone.
    expect(await stopBenchmark(server, { run: id() })).toMatchObject({ other: { run } });
    expect(await stopBenchmark(server, { run })).toMatchObject({ found: true, clean: true });
    const events = await follow(run);
    expect(events.find((event) => event.event === "stopped")).toMatchObject({ why: "asked" });
    expect(events.at(-2)).toMatchObject({ event: "cleaned" });
    await stopBenchmark(server, { forget: run });
    expectAsBefore();
  }, 600_000);

  it("stops by itself when the memory runs out", async () => {
    const available = Number(
      must("awk '$1 == \"MemAvailable:\" {print int($2 / 1024)}' /proc/meminfo"),
    );
    // The limit is set high, so that the machine isn't really brought to its end.
    const eat = `python3 -c "
import time
kept = []
for _ in range(40):
    kept.append(b'x' * (64 * 1024 * 1024)); time.sleep(0.2)
time.sleep(40)"`;
    const { run } = await start([...postgres(eat, "tools"), ...CPU], {
      limits: { minAvailableMb: available - 1500, minFreeDiskMb: 2048, maxMemoryPressure: 50 },
    });
    const events = await follow(run);
    expect(events.find((event) => event.event === "stopped")).toMatchObject({ why: "memory" });
    // Nothing starts after it.
    expect(events.some((event) => event.event === "begin" && event.test === "cpu-one")).toBe(false);
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({
      found: false,
      clean: true,
    });
    expectAsBefore();
  }, 600_000);

  it.each<[string, string, "service" | "tools"]>([
    ["a program in the load", `python3 -c "b'x' * (4 * 1024 * 1024 * 1024)"; sleep 5`, "tools"],
    ["the load itself", `exec python3 -c "b'x' * (4 * 1024 * 1024 * 1024)"`, "tools"],
    [
      "one program after the other",
      `for n in 1 2 3 4 5 6 7 8; do python3 -c "b'x' * (4 * 1024 * 1024 * 1024)"; done; sleep 5`,
      "tools",
    ],
    ["a program beside the database", "head -c 2000m /dev/zero | tail; sleep 5", "service"],
  ])(
    "loses only the test whose own container reached its memory limit: %s",
    async (_what, eat, inside) => {
      const { run } = await start([...postgres(eat, inside), ...CPU]);
      const events = await follow(run);
      expect(events.find((event) => event.event === "failed")).toMatchObject({
        test: "service-db",
        code: 137,
      });
      expect(events.some((event) => event.event === "stopped")).toBe(false);
      expect(events.some((event) => event.event === "result" && event.test === "cpu-one")).toBe(
        true,
      );
      expect(await stopBenchmark(server, { forget: run })).toMatchObject({ clean: true });
      expectAsBefore();
    },
    600_000,
  );

  it("stops when the kernel ends a program that isn't the benchmark's", async () => {
    const { run } = await start(LONG);
    await until("the test", () => runs("load"));
    // The kernel may end its shell as well, so it may fail.
    sh(
      `docker run --rm --name bench-other --memory 64m --memory-swap 64m ${BUSYBOX} sh -c 'head -c 500m /dev/zero | tail > /dev/null; sleep 1'`,
    );
    const events = await follow(run);
    expect(events.find((event) => event.event === "stopped")).toMatchObject({ why: "killed" });
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({ clean: true });
    expectAsBefore();
  }, 600_000);

  it("stops when a program outside Docker is ended right after one of its own", async () => {
    const { run } = await start([
      ...postgres(`exec python3 -c "b'x' * (4 * 1024 * 1024 * 1024)"`, "tools"),
      ...LONG,
    ]);
    const events: BenchmarkEvent[] = [];
    for (let from = 1; !events.some((event) => event.event === "failed"); ) {
      const reading = await readBenchmark(server, run, from);
      expect(reading.state).toBe("working");
      events.push(...reading.events);
      from = reading.next;
    }
    expect(events.find((event) => event.event === "failed")).toMatchObject({ code: 137 });
    // Over the limit of its own unit: the machine has memory left.
    sh(
      "sudo -n systemd-run --quiet --wait --collect --unit=bench-other -p MemoryMax=32M -p MemorySwapMax=0 sh -c 'head -c 200m /dev/zero | tail > /dev/null'",
    );
    const all = await follow(run);
    expect(all.find((event) => event.event === "stopped")).toMatchObject({ why: "killed" });
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({ clean: true });
    expectAsBefore();
  }, 600_000);

  it("stops when an app on the server gets unhealthy", async () => {
    const { run } = await start(LONG);
    await until("the test", () => runs("load"));
    must("docker pause bench-shop-app");
    const events = await follow(run);
    must("docker unpause bench-shop-app");
    expect(events.find((event) => event.event === "stopped")).toMatchObject({
      why: "app",
      app: "shop",
    });
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({ clean: true });
    await until(
      "the app's health",
      () => sh("docker ps --filter health=healthy -q | wc -l").out.trim() === "2",
    );
    expectAsBefore();
  }, 600_000);

  it("is removed when the runner is killed", async () => {
    const { run } = await start([...CPU, ...postgres("sleep 50")]);
    await until("the database", () => runs("server"));
    must("sudo -n systemctl kill -s KILL opscrew-benchmark");
    await until("the unit's end", () => !working());
    // Nobody ran another command: systemd's own ExecStopPost removed it, and ended the log.
    expect(existsSync("/var/lib/opscrew-benchmark")).toBe(false);
    const events = await follow(run);
    expect(events.some((event) => event.event === "result")).toBe(true);
    expect(events.find((event) => event.event === "stopped")).toMatchObject({ why: "interrupted" });
    expect(events.at(-1)).toMatchObject({ event: "done" });
    await stopBenchmark(server, { forget: run });
    expectAsBefore();
  }, 600_000);

  it("names and removes what a power cut left", async () => {
    const { run } = await start(postgres("sleep 50"));
    await until("the database", () => runs("server"));
    // Without its own script the unit's end can remove nothing, as when the power goes.
    must(
      `sudo -n mv /var/lib/opscrew-benchmark/${run}/run.sh /var/lib/opscrew-benchmark/${run}/gone.sh`,
    );
    must("sudo -n systemctl kill -s KILL opscrew-benchmark");
    await until("the unit's end", () => !working());
    await pause(1000);
    const facts = await inspectBenchmark(server);
    expect(facts.leftovers.map((left) => left.id)).toEqual([run]);
    expect(facts.containers.some((c) => c.image === POSTGRES && c.project === undefined)).toBe(
      false,
    );
    // The next run removes it before it starts its own.
    const next = await start(CPU);
    expect(next.result).toEqual({ started: true });
    expect(sh("docker ps -aq --filter label=opscrew.benchmark --filter name=server").out).toBe("");
    await follow(next.run);
    expect(await stopBenchmark(server, { forget: next.run })).toMatchObject({
      found: false,
      clean: true,
    });
    expectAsBefore();
  }, 600_000);

  it("starts beside nothing else that is at work on the app", async () => {
    must("sudo -n sh -c 'echo \"rotation abc\" > /srv/apps/shop/.snapshots/.held'");
    expect((await start(CPU)).result).toEqual({
      started: false,
      refusal: { why: "held", app: "shop", line: "rotation abc" },
    });
    must("sudo -n rm /srv/apps/shop/.snapshots/.held");
    const deploy = spawn("sudo", ["-n", "flock", "/srv/apps/shop/.start.lock", "sleep", "8"]);
    await pause(500);
    expect((await start(CPU)).result).toEqual({
      started: false,
      refusal: { why: "busy", app: "shop" },
    });
    await until("the refused run's end", () => !working());
    expect(existsSync("/var/lib/opscrew-benchmark")).toBe(false);
    await new Promise((resolve) => deploy.on("close", resolve));
    // The held file changed its folder's time.
    must(`touch ${marker}`);
    before = inventory();
  }, 300_000);

  it("lets one of two starts at the same moment begin, and tells the other about it", async () => {
    const both = await Promise.all([start(LONG), start(LONG, {}, new Server())]);
    const begun = both.filter(({ result }) => result.started);
    expect(begun).toHaveLength(1);
    const run = begun[0]?.run;
    expect(both.find(({ result }) => !result.started)?.result).toMatchObject({
      refusal: { why: "running", run },
    });
    expect(existsSync(`/var/lib/opscrew-benchmark/${run}/run.sh`)).toBe(true);
    expect(await stopBenchmark(server, { run })).toMatchObject({ found: true, clean: true });
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({ clean: true });
    expectAsBefore();
  }, 600_000);

  it("runs for a login that becomes root through Docker only", async () => {
    const deploy = new Server("bench-deploy");
    const { run, result } = await start(CPU, {}, deploy);
    expect(result).toEqual({ started: true });
    const events = await follow(run, deploy);
    expect(events.some((event) => event.event === "result")).toBe(true);
    expect(await stopBenchmark(deploy, { rootImage: BUSYBOX, forget: run })).toMatchObject({
      found: false,
      clean: true,
    });
    expectAsBefore();
  }, 600_000);

  it("removes the image it became root in, when the server didn't have it", async () => {
    const deploy = new Server("bench-deploy");
    must(`docker image rm -f ${CADDY} > /dev/null 2>&1 || true`);
    must(`touch ${marker}`);
    before = inventory();
    expect(await rootImageMissing(deploy, CADDY)).toBe(true);
    const plan = planOf(LONG);
    const run = id();
    expect(
      await startBenchmark(deploy, {
        plan,
        run,
        approvedHash: benchmarkPlanHash(plan),
        rootImage: CADDY,
        dropRootImage: true,
      }),
    ).toEqual({ started: true });
    expect(await rootImageMissing(deploy, CADDY)).toBe(false);
    // Nobody comes back: the run's own end removes it.
    must("sudo -n systemctl kill -s TERM opscrew-benchmark");
    await until("the run's end", () => !working());
    expect(await rootImageMissing(deploy, CADDY)).toBe(true);
    // Fetching the report needs it once more.
    expect(await stopBenchmark(deploy, { rootImage: CADDY, forget: run })).toMatchObject({
      clean: true,
    });
    await dropRootImage(deploy, CADDY);
    expectAsBefore();
    // One a container uses stays, and there is nothing more to do about it.
    expect(await dropRootImage(deploy, NODE)).toBe(true);
    expect(await rootImageMissing(deploy, NODE)).toBe(false);
  }, 600_000);

  it("says that the image it became root in is still there when the stop itself uses it", async () => {
    const deploy = new Server("bench-deploy");
    must(`docker image rm -f ${CADDY} > /dev/null 2>&1 || true`);
    must(`touch ${marker}`);
    before = inventory();
    const plan = planOf(LONG);
    const run = id();
    await startBenchmark(deploy, {
      plan,
      run,
      approvedHash: benchmarkPlanHash(plan),
      rootImage: CADDY,
      dropRootImage: true,
    });
    // As from another computer, which finds the image there and knows only this answer.
    const stopped = await stopBenchmark(deploy, { rootImage: CADDY });
    expect(stopped).toMatchObject({ found: true, clean: true, rootImage: true });
    expect(await stopBenchmark(deploy, { rootImage: CADDY, forget: run })).toMatchObject({
      clean: true,
      rootImage: true,
    });
    expect(await dropRootImage(deploy, CADDY)).toBe(true);
    expect(await rootImageMissing(deploy, CADDY)).toBe(true);
    expectAsBefore();
  }, 600_000);

  it("runs without Docker, as nobody, and installs nothing", async () => {
    const native = everything.flatMap((test): Tests => {
      if (test.kind === "web" || test.kind === "service" || test.kind === "game") return [];
      return [test];
    });
    const { run } = await start(native, { mode: "host", dataPath: "/srv/data" });
    await until("a tool", () => sh("pgrep -u nobody sysbench").code === 0, 200);
    const events = await follow(run);
    for (const event of events) console.log(JSON.stringify(event).slice(0, 1500));
    expect(
      events.filter((event) => ["failed", "skipped", "stopped", "left"].includes(event.event)),
    ).toEqual([]);
    expect(await stopBenchmark(server, { forget: run })).toMatchObject({
      found: false,
      clean: true,
    });
    expectAsBefore();
  }, 600_000);
});
