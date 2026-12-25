// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion in scripts.
/** The benchmark's scripts and plan (feature 106): what they may contain, and that `sh` reads them. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serverWide, UNIT, V1, V2 } from "./__fixtures__/kernel-log";
import { BASH_AVAILABLE } from "./__fixtures__/shell-harness";
import {
  parseBenchmarkEvent,
  readBenchmark,
  readBenchmarkScript,
  runningBenchmark,
  runningBenchmarkScript,
  startBenchmark,
  startBenchmarkScript,
  stopBenchmark,
  stopBenchmarkScript,
} from "./benchmark";
import { benchmarkLookScript } from "./benchmark-look";
import { type BenchmarkPlan, BenchmarkPlanSchema, benchmarkPlanHash } from "./benchmark-plan";
import { imagesOf, packagesFor, renderBenchmarkScript, secretVariable } from "./benchmark-script";

const RUN = "0123456789ab";
const image = (name: string) => `${name}@sha256:${"a".repeat(64)}`;

/** A plan with a test of every kind. */
function fullPlan(change: Partial<BenchmarkPlan> = {}): BenchmarkPlan {
  const common = { seconds: 20, memoryMb: 64, writesMb: 0 };
  const runs = { runSeconds: 2, repeat: 3 };
  return BenchmarkPlanSchema.parse({
    kind: "benchmark",
    version: 1,
    app: "shop",
    environment: "prod",
    slower: ["shop"],
    server: {
      id: "00112233445566778899aabbccddeeff",
      name: "app",
      model: "Test CPU",
      cores: 2,
      memoryMb: 4096,
      arch: "amd64",
      virtualization: "kvm",
    },
    mode: "docker",
    tools: { image: image("debian:12"), packages: ["curl"], downloads: [], seconds: 40 },
    apps: ["shop"],
    units: [],
    limits: { minAvailableMb: 200, minFreeDiskMb: 2048, maxMemoryPressure: 10 },
    totalSeconds: 300,
    maxSeconds: 900,
    tests: [
      { kind: "cpu", id: "cpu-one", ...common, ...runs, threads: 1 },
      { kind: "memory", id: "memory", ...common, ...runs, threads: [1, 2], blockMb: 128 },
      { kind: "disk", id: "disk", ...common, ...runs, fileMb: 256, ioMb: 64, syncMb: 16 },
      { kind: "tls", id: "tls", ...common, ...runs },
      { kind: "wake", id: "wake", ...common, ...runs },
      {
        kind: "web",
        id: "web-shop",
        ...common,
        ...runs,
        container: { project: "shop", service: "app" },
        url: "http://127.0.0.1:3000/healthz",
        ratePerSecond: 20,
      },
      {
        kind: "game",
        id: "game-arena",
        ...common,
        ...runs,
        app: "arena",
        container: { project: "arena", service: "app" },
        protocol: "a2s",
        port: 27015,
        busy: true,
      },
      {
        kind: "service",
        id: "service-db",
        ...common,
        service: "postgres",
        server: {
          image: image("postgres:17"),
          hostname: "db",
          environment: { POSTGRES_PASSWORD: "@@password@@", POSTGRES_USER: "it's" },
          files: [{ target: "/etc/x/my.cnf", content: "a = 'b'\nc = $d\n" }],
          dataDirs: ["/var/lib/postgresql/data"],
          ownUser: false,
          capabilities: ["CHOWN", "SETUID"],
          memoryMb: 256,
        },
        secrets: [{ name: "password", format: "hex32" }],
        ready: ["pg_isready", "-h", "127.0.0.1"],
        readySeconds: 60,
        steps: [
          {
            id: "fill",
            in: "service",
            script: "true",
            limitSeconds: 9,
            repeat: 1,
            measures: false,
            memoryMb: 64,
          },
          {
            id: "read",
            in: "tools",
            script: "echo $S_PASSWORD",
            limitSeconds: 9,
            repeat: 3,
            measures: true,
            memoryMb: 64,
          },
          {
            id: "write",
            in: { image: image("other:1") },
            script: "true",
            limitSeconds: 9,
            repeat: 1,
            measures: true,
            memoryMb: 64,
          },
        ],
      },
      { kind: "sqlite", id: "sqlite", ...common, ...runs },
      {
        kind: "internet",
        id: "internet",
        ...common,
        image: image("node:24"),
        client: {
          url: "https://registry.npmjs.org/@m-lab/ndt7/-/ndt7-0.1.5.tgz",
          sha256: "b".repeat(64),
          version: "0.1.5",
        },
        trafficMb: 3000,
        provider: "M-Lab",
        privacyPolicy: "https://www.measurementlab.net/privacy/",
        consent: "M-Lab publishes the result.",
      },
    ],
    ...change,
  });
}

/** The same server without Docker: only what runs unpacked on it. */
function hostPlan(): BenchmarkPlan {
  const plan = fullPlan();
  return BenchmarkPlanSchema.parse({
    ...plan,
    mode: "host",
    units: ["opscrew-gamesrv-arena.service"],
    dataPath: "/srv/data",
    tests: plan.tests.flatMap((test): BenchmarkPlan["tests"] => {
      if (test.kind === "web" || test.kind === "service" || test.kind === "internet") return [];
      if (test.kind === "game") {
        const { container: _none, ...native } = test;
        return [native];
      }
      return [test];
    }),
  });
}

describe.skipIf(!BASH_AVAILABLE)("the scripts", () => {
  it.each([
    ["look", benchmarkLookScript()],
    ["start", startBenchmarkScript(fullPlan(), RUN)],
    ["run with Docker", renderBenchmarkScript(fullPlan(), RUN)],
    ["run without Docker", renderBenchmarkScript(hostPlan(), RUN)],
    ["read", readBenchmarkScript(RUN, 1)],
    ["running", runningBenchmarkScript()],
    ["stop", stopBenchmarkScript({ run: RUN, forget: RUN })],
    ["undo", stopBenchmarkScript({ run: RUN, undo: "0a1b2c3d4e5f" })],
  ])("sh reads the %s script", (_name, script) => {
    const read = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
    expect(read.stderr).toBe("");
    expect(read.status).toBe(0);
  });
});

describe("the runner", () => {
  const script = renderBenchmarkScript(fullPlan(), RUN);
  const containers = script.split("\n").join(" ").split("docker run ").slice(1);

  it("labels and limits every container, and gives none a folder but the run's own", () => {
    expect(containers.length).toBe(3);
    for (const command of containers) {
      expect(command).toContain('--label "$LABEL=$RUN"');
      // By which the kernel's log names it.
      expect(command).toContain('--cidfile "$DIR/ids/$IDS"');
      expect(command).toMatch(/--memory \S+m --memory-swap \S+m --cpus \S+ /);
      expect(command).toContain("--cap-drop ALL");
      expect(command).toContain("--security-opt no-new-privileges");
      expect(command).toContain("--pull never");
      expect(command).not.toContain("--privileged");
      const upToImage = command.slice(0, command.indexOf("@sha256") + 1 || 1200);
      for (const [, mount] of upToImage.matchAll(/ -v "([^"]+)"/g)) {
        expect(mount).toMatch(/^\$(DIR|WORK)[/:]/);
      }
    }
  });

  it("gives only the preparation and the internet test a way out", () => {
    const { tests } = fullPlan();
    const without = renderBenchmarkScript(
      fullPlan({ tests: tests.filter((test) => test.kind !== "internet") }),
      RUN,
    );
    expect(script.match(/\bbridge\b/g)?.length).toBe(3);
    expect(without.match(/\bbridge\b/g)?.length).toBe(1);
    expect(without).toMatch(/tool \d+ 512 1 bridge/);
    expect(without).not.toContain("ndt7");
  });

  it("reads the time the host took around each CPU test, and only there", () => {
    const cpu = /^test_0\(\) \{[\s\S]*?^\}$/m.exec(script)?.[0] ?? "";
    expect(cpu.match(/^steal$/gm)).toHaveLength(2);
    expect(script.match(/^\s*steal$/gm)).toHaveLength(2);
  });

  it("lists an image before it pulls it, and never forces a removal", () => {
    expect(script).toMatch(/>> "\$DIR\/pulled"\n {2}watched 420 docker pull/);
    expect(script).not.toMatch(/image rm (-f|--force)/);
    expect(script).not.toContain("prune");
  });

  it("holds no secret: its own server's passwords are made on the server", () => {
    expect(script).toContain("@@password@@");
    expect(script).toContain("value=$(random 32)");
  });

  it("names the app that stopped answering, a native game by its app's name", () => {
    expect(renderBenchmarkScript(hostPlan(), RUN)).toContain(
      'app=${unit#opscrew-gamesrv-}; end_run app "${app%.service}"',
    );
  });

  it("is made from the plan and the run's id alone", () => {
    expect(renderBenchmarkScript(fullPlan(), RUN)).toBe(script);
  });

  it("runs nothing in a container on a server without Docker", () => {
    const calls = renderBenchmarkScript(hostPlan(), RUN);
    expect(calls).toContain("MODE=host");
    expect(calls).not.toMatch(/^image 'debian/m);
    expect(calls).toContain("WORK=/srv/data/.opscrew-benchmark-$RUN");
  });
});

/** The server at one look of the guard's: the kernel's log, and how many programs it ended so far. */
interface KernelLook {
  /** Absent: the log can't be read. */
  log?: readonly string[];
  kills: number;
  /** What the log gets a moment later. */
  later?: readonly string[];
}

/**
 * What the runner says at each of `looks` after the first, under the real `sh`: `spent` when only
 * the test at work is lost, `stopped killed` when the run ends, `on` when nothing happened.
 */
function kernelLooks(looks: readonly KernelLook[], own: readonly string[], mode = "docker") {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-benchmark-kills-")).replace(/\\/g, "/");
  try {
    mkdirSync(join(dir, "ids"));
    own.forEach((id, n) => {
      // As `docker run --cidfile` writes it: without a line's end.
      writeFileSync(join(dir, "ids", String(n)), id);
    });
    looks.forEach(({ log, kills, later }, n) => {
      const text = (lines: readonly string[]) => lines.map((line) => `${line}\n`).join("");
      if (log !== undefined) writeFileSync(join(dir, `log.${n}`), text(log));
      if (later !== undefined) writeFileSync(join(dir, `later.${n}`), text(later));
      writeFileSync(join(dir, `kills.${n}`), `nr_free_pages 1\noom_kill ${kills}\nballoon 0\n`);
    });
    const script = renderBenchmarkScript(fullPlan(), RUN);
    const functions = script
      .slice(script.indexOf("oom_kills() {"), script.indexOf("guard() {"))
      .replaceAll("/dev/kmsg", `${dir}/kmsg`)
      .replaceAll("/proc/vmstat", `${dir}/vmstat`);
    const run = spawnSync("sh", ["-s"], {
      encoding: "utf8",
      input: `set -u
DIR='${dir}' MODE=${mode} RUN=${RUN} ENDING='' SPENT=''
end_run() { ENDING=1; echo "stopped $*"; }
sleep() { [ ! -f "$DIR/later.$n" ] || cat "$DIR/later.$n" >> "$DIR/kmsg"; rm -f "$DIR/later.$n"; }
at() { n=$1; rm -f "$DIR/kmsg"; [ ! -f "$DIR/log.$n" ] || cp "$DIR/log.$n" "$DIR/kmsg"; cp "$DIR/kills.$n" "$DIR/vmstat"; }
${functions}
at 0
begin_kills
for look in ${looks
        .slice(1)
        .map((_, n) => n + 1)
        .join(" ")}; do
  at "$look"
  SPENT=''
  no_kill || continue
  if [ -n "$SPENT" ]; then echo spent; else echo on; fi
done
`,
    });
    expect(run.stderr).toBe("");
    return run.stdout.trim().split("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!BASH_AVAILABLE)("a program the kernel ended for lack of memory", () => {
  const before = ["6,1200,100000,-;docker0: port 1(veth0) entered forwarding state"];
  /** The log had `before`, then came `lines` and as many kills as they name. */
  const after = (lines: readonly string[], kills: number, own = [V2.id]) =>
    kernelLooks(
      [
        { log: before, kills: 11 },
        { log: [...before, ...lines], kills: 11 + kills },
      ],
      own,
    );

  it("costs only its test when the run's own container reached its limit, on cgroup v1 and v2", () => {
    expect(after(V1.kill, 1, ["0".repeat(64), V1.id])).toEqual(["spent"]);
    expect(after(V2.kill, 1)).toEqual(["spent"]);
    expect(after([...V2.kill, ...V2.next], 2)).toEqual(["spent"]);
  });

  it("ends the run when it was in another container, or outside Docker", () => {
    expect(after(V1.kill, 1, [V2.id])).toEqual(["stopped killed"]);
    expect(after(V2.kill, 1, [V1.id])).toEqual(["stopped killed"]);
    expect(after(V2.kill, 1, [])).toEqual(["stopped killed"]);
    expect(after(UNIT, 1)).toEqual(["stopped killed"]);
    expect(after([...V2.kill, ...UNIT], 2)).toEqual(["stopped killed"]);
  });

  it("ends the run when the whole server had no memory, also when the victim is the run's own", () => {
    const own = serverWide(`/system.slice/docker-${V2.id}.scope`, 1300);
    expect(after(own, 1)).toEqual(["stopped killed"]);
    expect(after(serverWide(`/docker/${V1.id}`, 1300), 1, [V1.id])).toEqual(["stopped killed"]);
    expect(after([...own, ...V2.kill], 2)).toEqual(["stopped killed"]);
    // The limit of a group around the containers isn't the run's either.
    const around = V2.kill.map((line) =>
      line.replace(/oom_memcg=[^,]+/, "oom_memcg=/system.slice"),
    );
    expect(after(around, 1)).toEqual(["stopped killed"]);
  });

  it("is counted once: a later one elsewhere ends the run", () => {
    const first = [...before, ...V2.kill];
    expect(
      kernelLooks(
        [
          { log: before, kills: 11 },
          { log: first, kills: 12 },
          { log: first, kills: 12 },
          { log: [...first, ...V2.next], kills: 13 },
          { log: [...first, ...V2.next, ...UNIT], kills: 14 },
        ],
        [V2.id],
      ),
    ).toEqual(["spent", "on", "spent", "stopped killed"]);
    // Nor does one from before the run stand for one of the run's.
    expect(
      kernelLooks(
        [
          { log: first, kills: 12 },
          { log: first, kills: 13 },
        ],
        [V2.id],
      ),
    ).toEqual(["stopped killed"]);
  });

  it("ends the run when the log can't tell whose it was", () => {
    // Not readable at all, or not at the start; or the lines with the container are missing.
    expect(kernelLooks([{ kills: 11 }, { kills: 12 }], [V2.id])).toEqual(["stopped killed"]);
    expect(kernelLooks([{ kills: 11 }, { log: V2.kill, kills: 12 }], [V2.id])).toEqual([
      "stopped killed",
    ]);
    expect(kernelLooks([{ log: before, kills: 11 }, { kills: 12 }], [V2.id])).toEqual([
      "stopped killed",
    ]);
    expect(after([], 1)).toEqual(["stopped killed"]);
    expect(after(V2.kill.slice(-1), 1)).toEqual(["stopped killed"]);
    // The log was full, so the first of two kills is gone from it.
    const full = (kills: number) =>
      kernelLooks(
        [
          { log: before, kills: 11 },
          { log: V2.next, kills: 11 + kills },
        ],
        [V2.id],
      );
    expect(full(2)).toEqual(["stopped killed"]);
    // Every kill is accounted for, so what else is gone doesn't matter.
    expect(full(1)).toEqual(["spent"]);
    expect(
      kernelLooks(
        [
          { log: before, kills: 11 },
          { log: [...before, ...V2.kill], kills: 12 },
        ],
        [V2.id],
        "host",
      ),
    ).toEqual(["stopped killed"]);
  });

  it("goes by the log's own numbers: no clock, and no line a program wrote", () => {
    const clock = (time: string) => V2.kill.map((line) => line.replace(/,\d+,-;/, `,${time},-;`));
    expect(after(clock("0"), 1)).toEqual(["spent"]);
    expect(after(clock("99999999999999"), 1)).toEqual(["spent"]);
    // What a program writes there has another first number than the kernel's own.
    const said = V2.kill.map((line) => line.replace(/^\d/, "12"));
    expect(after(said, 1)).toEqual(["stopped killed"]);
    expect(after([...said, ...V2.next], 1)).toEqual(["spent"]);
  });

  it("waits a moment for the kernel's line", () => {
    const look = (later: readonly string[]) =>
      kernelLooks(
        [
          { log: before, kills: 11 },
          { log: before, kills: 12, later },
        ],
        [V2.id],
      );
    expect(look(V2.kill)).toEqual(["spent"]);
    expect(look(UNIT)).toEqual(["stopped killed"]);
  });
});

describe("the plan", () => {
  it("refuses an address off the server, an image without a digest and a container without Docker", () => {
    const plan = fullPlan();
    const web = plan.tests.find((test) => test.kind === "web");
    const parse = (value: unknown) => BenchmarkPlanSchema.safeParse(value).success;
    for (const url of [
      "http://example.com/",
      "http://127.0.0.1:80@example.com/",
      "http://127.0.0.1/",
      "https://127.0.0.1:3000/",
      "http://127.0.0.1:3000/'; id; '",
    ]) {
      expect(parse({ ...plan, tests: [{ ...web, url }] }), url).toBe(false);
    }
    expect(parse({ ...plan, tools: { ...plan.tools, image: "debian:12" } })).toBe(false);
    expect(parse({ ...plan, mode: "host" })).toBe(false);
    expect(parse({ ...plan, tests: [web, web] })).toBe(false);
    expect(parse({ ...plan, dataPath: "/srv/apps/shop" })).toBe(false);
  });

  it("has a hash that changes with any test and with the server", () => {
    const plan = fullPlan();
    const hash = benchmarkPlanHash(plan);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(benchmarkPlanHash(fullPlan())).toBe(hash);
    expect(benchmarkPlanHash({ ...plan, server: { ...plan.server, id: null } })).not.toBe(hash);
    expect(benchmarkPlanHash({ ...plan, tests: plan.tests.slice(1) })).not.toBe(hash);
  });

  it("brings only the tools its tests need", () => {
    const { tests } = fullPlan();
    const cpu = tests.filter((test) => test.kind === "cpu");
    expect(packagesFor(cpu)).toEqual(["ca-certificates", "curl", "sysbench"]);
    expect(packagesFor(tests)).toContain("rt-tests");
    expect(tests.flatMap(imagesOf)).toEqual([
      image("postgres:17"),
      image("other:1"),
      image("node:24"),
    ]);
    expect(secretVariable("root-password")).toBe("S_ROOT_PASSWORD");
  });
});

/** A server that answers each command with what `answer` gives for its input. */
function server(
  answer: (
    command: string,
    input: string | undefined,
  ) => { stdout?: string; exitCode?: number; stderr?: string },
) {
  const seen: string[] = [];
  return {
    seen,
    host: "server",
    run: async (command: string, options?: { input?: string }) => {
      seen.push(command);
      const { stdout = "", stderr = "", exitCode = 0 } = answer(command, options?.input);
      return { stdout, stderr, exitCode, timedOut: false };
    },
  };
}
const root = (stdout: string, exitCode = 0, stderr = "") =>
  server((command) =>
    command.includes("opscrew-host: privilege")
      ? { stdout: "root\n" }
      : { stdout, exitCode, stderr },
  );

describe("starting, reading and stopping", () => {
  const plan = fullPlan();
  const input = { plan, run: RUN, approvedHash: benchmarkPlanHash(plan) };

  it("starts only the approved plan", async () => {
    const remote = root("1766570000 start\n");
    await expect(
      startBenchmark(remote, { ...input, approvedHash: "0".repeat(64) }),
    ).rejects.toThrow(/not the approved one/);
    expect(remote.seen).toEqual([]);
    await expect(startBenchmark(remote, input)).resolves.toEqual({ started: true });
  });

  it("says what else is at work", async () => {
    await expect(
      startBenchmark(root("running ba9876543210 1766570300\n", 75), input),
    ).resolves.toEqual({
      started: false,
      refusal: { why: "running", run: "ba9876543210", ends: 1766570300 },
    });
    await expect(startBenchmark(root("held shop rotation abc\n", 76), input)).resolves.toEqual({
      started: false,
      refusal: { why: "held", app: "shop", line: "rotation abc" },
    });
    await expect(startBenchmark(root("1766570000 busy shop\n"), input)).resolves.toEqual({
      started: false,
      refusal: { why: "busy", app: "shop" },
    });
    for (const [line, report] of [
      ["used report\n", true],
      ["used\n", false],
    ] as const) {
      await expect(startBenchmark(root(line, 77), input)).resolves.toEqual({
        started: false,
        refusal: { why: "used", report },
      });
    }
    await expect(
      startBenchmark(root("", 3, "opscrew: This server has no systemd.\n"), input),
    ).rejects.toThrow("This server has no systemd.");
  });

  it("reads whole lines only and knows the end", async () => {
    const encoded = Buffer.from('{"a": 1}\n').toString("base64");
    const remote = root(
      `@@log\n1766570001 begin cpu-one\n1766570002 result cpu-one run 1 ${encoded}\n1766570003 what now\n1766570003 end cpu-one\n17665@@end\n`,
    );
    await expect(readBenchmark(remote, RUN, 5)).resolves.toEqual({
      events: [
        { at: 1766570001, event: "begin", test: "cpu-one" },
        {
          at: 1766570002,
          event: "result",
          test: "cpu-one",
          step: "run",
          run: 1,
          output: '{"a": 1}\n',
        },
        { at: 1766570003, event: "end", test: "cpu-one" },
      ],
      next: 9,
      state: "working",
    });
    await expect(
      readBenchmark(root("@@log\n1766570009 done\n@@end\n"), RUN, 1),
    ).resolves.toMatchObject({ state: "ended" });
    // The runner and the unit's end were both killed.
    await expect(
      readBenchmark(root("@@dead\n@@log\n1766570009 begin disk\n@@end\n"), RUN, 1),
    ).resolves.toMatchObject({ state: "ended", next: 2 });
    await expect(readBenchmark(root("@@gone\n"), RUN, 1)).resolves.toMatchObject({ state: "gone" });
    await expect(readBenchmark(root("", 255), RUN, 1)).rejects.toThrow(/did not answer/);
  });

  it("reads each kind of line", () => {
    const read = (line: string) => parseBenchmarkEvent(`1766570000 ${line}`);
    expect(read("stopped app shop")).toMatchObject({ event: "stopped", why: "app", app: "shop" });
    expect(read("stopped oddly")).toBeUndefined();
    expect(read("skipped web-shop tool oha")).toMatchObject({ why: "tool", what: "oha" });
    expect(read("skipped web-shop disk")).toMatchObject({ why: "disk" });
    expect(read("stopped interrupted")).toMatchObject({ why: "interrupted" });
    expect(read("measured")).toMatchObject({ event: "measured" });
    expect(read("skipped web-shop memory")).toEqual({
      at: 1766570000,
      event: "skipped",
      test: "web-shop",
      why: "memory",
    });
    expect(read("tools sysbench fio ")).toMatchObject({ names: ["sysbench", "fio"] });
    expect(read(`note ${Buffer.from('{"é": 1}').toString("base64")}`)).toMatchObject({
      text: '{"é": 1}',
    });
    expect(renderBenchmarkScript(fullPlan(), RUN, "it's")).toContain(
      `log 'note ${Buffer.from("it's").toString("base64")}'`,
    );
    expect(read("udp 12")).toMatchObject({ errors: 12 });
    expect(read(`failed disk fill 1 1 ${Buffer.from("no").toString("base64")}`)).toMatchObject({
      code: 1,
      error: "no",
    });
    expect(parseBenchmarkEvent("garbage")).toBeUndefined();
  });

  it("says whether everything is gone", async () => {
    await expect(stopBenchmark(root("removed\n"))).resolves.toEqual({
      found: true,
      clean: true,
      left: [],
    });
    // The run brought the image a login becomes root in, and it is still there.
    await expect(stopBenchmark(root("root-image\nremoved\n"))).resolves.toEqual({
      found: true,
      clean: true,
      left: [],
      rootImage: true,
    });
    await expect(stopBenchmark(root("nothing\n"))).resolves.toEqual({
      found: false,
      clean: true,
      left: [],
    });
    await expect(stopBenchmark(root("left 0123456789ab\nremoved\n"))).resolves.toEqual({
      found: true,
      clean: false,
      left: ["files"],
    });
    await expect(
      stopBenchmark(root("running ba9876543210 1766570300\nother\n"), { run: RUN }),
    ).resolves.toEqual({
      found: false,
      clean: true,
      left: [],
      other: { run: "ba9876543210", ends: 1766570300 },
    });
    await expect(stopBenchmark(root("", 1))).rejects.toThrow(/could not check/);
  });

  it("tells other commands of a run at work, and nothing when the server can't say", async () => {
    await expect(runningBenchmark(root("running 0123456789ab 1766570300\n"))).resolves.toEqual({
      run: RUN,
      ends: 1766570300,
    });
    await expect(runningBenchmark(root(""))).resolves.toBeUndefined();
    await expect(runningBenchmark(root("running 0123456789ab 1\n", 255))).resolves.toBeUndefined();
  });
});
