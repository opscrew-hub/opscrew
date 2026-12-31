/** `opscrew benchmark` in a script and in a terminal, against a faked server (feature 106, T10603). */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BenchmarkPlanFileSchema,
  BenchmarkReportSchema,
  recordServerAddress,
} from "@opscrew/agents";
import {
  BENCHMARK_START,
  BenchmarkTestServer,
  ScriptedApprovalHandler,
  SERVER_IPV4,
} from "@opscrew/agents/testing";
import { claimLocalState, resolveProjectPaths } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { projectContext, run } from "../ui/__fixtures__/harness";
import { stagingProjects } from "../ui/__fixtures__/snapshots";

const RUN = "0123456789ab";
const OTHER = "ba9876543210";
/** The log of a run that is still at work. */
const AT_WORK = ["start", "tools curl", "begin cpu"].map((line) => `${BENCHMARK_START} ${line}`);
const projects = stagingProjects();

async function setup() {
  await projects.setup();
  const { root, env } = projects.project();
  const paths = resolveProjectPaths(root, { env, environment: "staging" });
  claimLocalState(paths);
  await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
  const server = new BenchmarkTestServer();
  let ids = 0;
  /** One command: its exit code, what it printed, and stdout as JSON. */
  const benchmark = async (
    args: string[],
    o: {
      approvals?: ScriptedApprovalHandler;
      onStop?: (stop: () => void) => () => void;
      /** Flags of `opscrew` itself, before the command. */
      global?: string[];
    } = {},
  ) => {
    const ctx = projectContext(projects.project(), { interactive: o.approvals !== undefined });
    const code = await run(
      withServices(ctx, {
        clock: { now: () => new Date(BENCHMARK_START * 1000) },
        ...(o.approvals === undefined ? {} : { approvalHandler: o.approvals }),
        ...(o.onStop === undefined ? {} : { onStop: o.onStop }),
        benchmark: {
          remote: server.remote,
          sleep: async () => {},
          runId: () => (ids++ === 0 ? RUN : OTHER),
        },
      }),
      ...(o.global ?? []),
      "benchmark",
      "--env",
      "staging",
      ...args,
    );
    return { code, output: ctx.output, errors: ctx.errors, json: () => JSON.parse(ctx.output) };
  };
  return { server, benchmark };
}

describe("opscrew benchmark", () => {
  it("plans on one computer and runs on another by the plan's hash, without a prompt (SC-10604)", async () => {
    const { server, benchmark } = await setup();
    const planned = await benchmark(["--plan-only", "--json"]);
    expect(planned.code).toBe(0);
    const plan = BenchmarkPlanFileSchema.parse(planned.json());
    expect(plan).toMatchObject({ runId: RUN, environment: "staging", server: "app" });
    expect(plan.internet).toBeUndefined();
    expect(server.calls).toEqual(["benchmark-look"]);

    const done = await benchmark(["--json", "--approve", plan.hash, "--run-id", plan.runId]);
    expect(done.code).toBe(0);
    const report = BenchmarkReportSchema.parse(done.json());
    expect(report).toMatchObject({ runId: RUN, planHash: plan.hash, outcome: "completed" });
    expect(`${planned.output}${done.output}${done.errors}`).not.toContain(SERVER_IPV4);

    // Fetched again by its id, and compared with from a file.
    const file = join(projects.project().root, "report.json");
    await writeFile(file, done.output);
    expect((await benchmark(["--fetch", RUN, "--json"])).json()).toEqual(report);
    const again = await benchmark(["--plan-only", "--previous", "report.json"]);
    expect(again.code).toBe(0);
    expect(again.output).toContain(`--env staging --previous report.json --approve ${plan.hash}\n`);
  });

  it("starts the approved run and ends with --no-wait, as JSON and in words", async () => {
    const { server, benchmark } = await setup();
    const plan = BenchmarkPlanFileSchema.parse((await benchmark(["--plan-only", "--json"])).json());
    const approve = ["--approve", plan.hash, "--no-wait"];
    const { code, json } = await benchmark([...approve, "--run-id", RUN, "--json"]);
    expect(code).toBe(0);
    const at = (seconds: number) => new Date((BENCHMARK_START + seconds) * 1000).toISOString();
    expect(json()).toEqual({
      kind: "opscrew-benchmark-started",
      schemaVersion: 1,
      cliVersion: plan.cliVersion,
      runId: RUN,
      planHash: plan.hash,
      startedAt: at(0),
      endsAt: at(plan.totalSeconds),
      latestEnd: at(plan.maxSeconds),
    });
    expect(server.working?.run).toBe(RUN);
    // A second one doesn't wait for the first.
    server.look = { runs: `${RUN} ${BENCHMARK_START + 600}`, unit: "active" };
    const second = await benchmark([...approve, "--json"]);
    expect(second.code).toBe(1);
    expect(second.json().error.running).toMatchObject({ what: "benchmark", runId: RUN });
    // The next command without the flag follows it, as after a cut.
    const followed = await benchmark(["--json", "--approve", plan.hash]);
    expect(BenchmarkReportSchema.parse(followed.json())).toMatchObject({
      runId: RUN,
      outcome: "completed",
    });

    server.look = {};
    const { output } = await benchmark([...approve, "--run-id", OTHER]);
    expect(output).toContain(`The benchmark ${OTHER} is at work on the server.`);
    expect(output).toMatch(
      /It should end at about \d\d:\d\d UTC, and at \d\d:\d\d UTC at the latest\./,
    );
    expect(output).toContain(`\`opscrew benchmark --env staging --fetch ${OTHER}\``);
    expect(output).toContain(`\`opscrew benchmark --env staging --stop ${OTHER}\``);
  });

  it("prints the report instead when a --no-wait run is over at once", async () => {
    const { server, benchmark } = await setup();
    const { hash } = (await benchmark(["--plan-only", "--json"])).json();
    server.change = () =>
      ["start", "stopped memory", "cleaned", "done"].map((line) => `${BENCHMARK_START} ${line}`);
    const { code, json } = await benchmark(["--json", "--approve", hash, "--no-wait"]);
    expect(code).toBe(1);
    expect(BenchmarkReportSchema.parse(json()).reason?.code).toBe("memory");
  });

  it("writes the plan to the report.json of a workflow too, with or without --json", async () => {
    const { benchmark } = await setup();
    const file = join(projects.project().root, "opscrew-report.json");
    const hashes: string[] = [];
    for (const json of [["--json"], []]) {
      expect((await benchmark(["--plan-only", ...json], { global: ["--report", file] })).code).toBe(
        0,
      );
      const text = await readFile(file, "utf8");
      expect(text).not.toContain(SERVER_IPV4);
      const report = JSON.parse(text);
      expect(report).toMatchObject({
        status: "needs-approval",
        environment: "staging",
        plans: [{ kind: "host-apply", planHash: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      });
      hashes.push(report.plans[0].planHash);
    }
    // The run's id isn't part of the hash: the same tests are the same plan.
    expect(new Set(hashes).size).toBe(1);
  });

  it("shows the plan in a terminal, asks once, and prints the report", async () => {
    const { benchmark } = await setup();
    const approvals = new ScriptedApprovalHandler(() => true);
    const { code, output } = await benchmark([], { approvals });
    expect(code).toBe(0);
    expect(approvals.requests).toHaveLength(1);
    expect(approvals.requests[0]).toMatchObject({
      title: "Benchmark the app's server",
      details: expect.stringContaining("The tests, one at a time:"),
    });
    expect(output).toContain(`(run ${RUN})`);
    expect(output).toContain("Everything the benchmark brought to the server is removed.");
  });

  it("prints the hash and the command that runs exactly this plan", async () => {
    const { benchmark } = await setup();
    const { code, output } = await benchmark(["--plan-only", "--for", "web", "--internet"]);
    expect(code).toBe(0);
    expect(output).toMatch(
      /opscrew benchmark --env staging --for web --internet --approve [0-9a-f]{64}\n/,
    );
    expect(output).toContain("M-Lab publishes every result together with the server's public IP");
  });

  it("refuses another plan's hash and a run nobody approved", async () => {
    const { server, benchmark } = await setup();
    const wrong = await benchmark(["--json", "--approve", "0".repeat(64)]);
    expect(wrong.code).toBe(1);
    expect(wrong.json()).toMatchObject({
      kind: "opscrew-benchmark-error",
      schemaVersion: 1,
      error: { code: "APPROVAL_REFUSED", hint: expect.stringContaining("--approve ") },
    });
    expect((await benchmark([])).code).toBe(1);
    expect(new Set(server.calls)).toEqual(new Set(["benchmark-look"]));
  });

  it("says as JSON what is at work on the server and until when", async () => {
    const { server, benchmark } = await setup();
    server.look = { runs: `running ${OTHER} ${BENCHMARK_START + 600}`, unit: "active" };
    server.working = { run: OTHER, written: 1, ends: BENCHMARK_START + 600 };
    server.logs.set(OTHER, AT_WORK);
    const { code, json, errors } = await benchmark(["--fetch", OTHER, "--json"]);
    expect(code).toBe(1);
    expect(json().error).toMatchObject({
      code: "PHASE_PRECONDITION",
      running: { what: "benchmark", runId: OTHER, endsAt: "2026-12-24T12:10:00.000Z" },
    });
    expect(errors).toContain("still runs");
  });

  it("stops on Ctrl+C, reports what was measured, and ends with exit code 1", async () => {
    const { server, benchmark } = await setup();
    const { hash } = (await benchmark(["--plan-only", "--json"])).json();
    let stop = () => {};
    let reads = 0;
    server.onRead = () => {
      reads += 1;
      if (reads === 3) stop();
    };
    const { code, json } = await benchmark(["--json", "--approve", hash], {
      onStop: (given) => {
        stop = given;
        return () => {};
      },
    });
    expect(code).toBe(1);
    expect(BenchmarkReportSchema.parse(json())).toMatchObject({
      outcome: "stopped",
      cleanup: { complete: true },
    });
  });

  it("stops a run from another terminal, and says when there is none", async () => {
    const { server, benchmark } = await setup();
    const none = await benchmark(["--stop"]);
    expect(none.code).toBe(0);
    expect(none.output).toContain("No benchmark runs on the server, and none left anything there.");
    server.working = { run: OTHER, written: 1, ends: BENCHMARK_START + 600 };
    server.logs.set(OTHER, AT_WORK);
    const stopped = await benchmark(["--stop", "--json"]);
    expect(stopped.code).toBe(0);
    expect(stopped.json()).toMatchObject({
      kind: "opscrew-benchmark-stop",
      runId: OTHER,
      cleanup: { complete: true, left: [] },
    });
  });

  it("looks, and stops there, with --check", async () => {
    const { server, benchmark } = await setup();
    const { code, output } = await benchmark(["--check"]);
    expect(code).toBe(0);
    expect(output).toContain("CPU: AMD EPYC-Rome Processor, 2 cores");
    expect(server.calls).toEqual(["benchmark-look"]);
  });

  it("gives the internet test's terms before any plan, without a server", async () => {
    const { server, benchmark } = await setup();
    const { json } = await benchmark(["--internet-terms", "--json"]);
    expect(json()).toMatchObject({
      kind: "opscrew-benchmark-internet-terms",
      provider: "M-Lab (Measurement Lab)",
      privacyPolicy: "https://www.measurementlab.net/privacy/",
      testsADay: 4,
      consent: expect.stringContaining("public IP address"),
    });
    expect((await benchmark(["--internet-terms"])).output).toContain(json().consent);
    expect(server.calls).toEqual([]);
  });

  it.each([
    [["--json"], "a run needs the hash"],
    [["--check", "--json"], "--check has no JSON"],
    [["--check", "--stop"], "--check and --stop don't go together"],
    [["--fetch", RUN, "--internet"], "--internet doesn't go with --fetch"],
    [["--no-wait"], "--no-wait needs the hash of the plan"],
    [["--plan-only", "--no-wait"], "--no-wait doesn't go with --plan-only"],
    [["--fetch", RUN, "--no-wait"], "--no-wait doesn't go with --fetch"],
    [
      ["--approve", "0".repeat(64), "--no-wait", "--previous", "x.json"],
      "--previous doesn't go with --no-wait",
    ],
    [["--for", "minecraft"], 'no benchmark for "minecraft"'],
    [["--run-id", "x"], '"x" is no id of a benchmark'],
    [["--previous", "none.json"], "OpsCrew can't read none.json"],
  ])("refuses %j before it reaches the server", async (args, message) => {
    const { server, benchmark } = await setup();
    const { code, errors } = await benchmark(args);
    expect(code).toBe(2);
    expect(errors).toContain(message);
    expect(server.calls).toEqual([]);
  });
});
