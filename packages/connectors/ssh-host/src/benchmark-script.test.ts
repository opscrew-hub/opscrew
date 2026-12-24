// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion in scripts.
/** The benchmark's scripts and plan (feature 106): what they may contain, and that `sh` reads them. */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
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
    await expect(startBenchmark(root("used\n", 77), input)).resolves.toEqual({
      started: false,
      refusal: { why: "used" },
    });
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
