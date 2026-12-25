/** `opscrew benchmark` against a server that answers as a real one did (feature 106, T10603). */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { type OpsCrewError, resolveProjectPaths } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { inEnvironment } from "../advise/__fixtures__/environment";
import { SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import { recordOwnServer } from "../shared/server-record";
import { snapshotWorld, splitStagingPlan } from "../snapshot/__fixtures__/world";
import {
  BENCHMARK_START,
  BenchmarkTestServer,
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  OWN_IPV4,
  ownRunner,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { ServerBusyError } from "./refusal";
import {
  type BenchmarkOptions,
  endBenchmark,
  fetchBenchmark,
  launchBenchmark,
  offerBenchmark,
  parseRunId,
  resumeBenchmark,
  runBenchmark,
} from "./run";
import { hostKey, type RootImageNote, readBenchmarkStore, writeBenchmarkStore } from "./store";

const RUN = "0123456789ab";
const ROOT_IMAGE: RootImageNote = {
  server: "app",
  host: hostKey(SERVER_IPV4),
  image: SECOND_APP_ROOT_IMAGE,
};
const clock = { now: () => new Date(BENCHMARK_START * 1000) };

async function world(answer?: () => boolean) {
  const { deps, handler } = await snapshotWorld(
    inEnvironment(testPlan({ deployed: true }), "staging"),
    {
      clock,
      ...(answer === undefined ? {} : { answer }),
    },
  );
  // Beside prod, so that a command has to name its environment.
  const prod = resolveProjectPaths(deps.paths.root, { env: {} });
  await writeArtifact("plan", prod.files.plan, testPlan());
  const server = new BenchmarkTestServer();
  const options: BenchmarkOptions = {
    services: { remote: server.remote, sleep: async () => {}, runId: () => RUN },
  };
  const run = async (more: BenchmarkOptions = {}) => {
    const all = { ...options, ...more };
    return runBenchmark(deps, await offerBenchmark(deps, all), all);
  };
  return { deps, handler, server, options, run };
}

const busy = async (action: Promise<unknown>): Promise<ServerBusyError> => {
  const error = await action.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ServerBusyError);
  return error as ServerBusyError;
};

describe("a benchmark", () => {
  it("is approved by its plan's hash, runs, and reports without the server's address", async () => {
    const { deps, handler, server, options } = await world();
    const offer = await offerBenchmark(deps, options);
    expect(server.calls).toEqual(["benchmark-look"]);
    const { report, details } = await runBenchmark(deps, offer, options);
    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]).toMatchObject({
      kind: "host-apply",
      title: "Benchmark the app's server",
      planHash: offer.file.hash,
      details: offer.text,
    });
    expect(report).toMatchObject({ runId: RUN, planHash: offer.file.hash, outcome: "completed" });
    expect(details).toEqual([]);
    // The report is kept here, and the server's copy is gone.
    const store = await readBenchmarkStore(deps.paths);
    expect(store).toEqual({ pending: [], reports: [report], rootImages: [] });
    expect(server.logs.size).toBe(0);
    expect(server.calls.at(-1)).toBe("benchmark-stop");
    const file = await readFile(path.join(deps.paths.stateDir, "benchmark.json"), "utf8");
    const shown = [
      file,
      JSON.stringify([offer.file, report, deps.audit.entries, handler.requests]),
      deps.reporter.text(),
    ].join("\n");
    expect(shown).not.toContain(SERVER_IPV4);
    expect(deps.reporter.text()).toContain("Test 1 of");
    expect(deps.audit.entries.map((entry) => entry.action)).toEqual(
      expect.arrayContaining(["run a benchmark", "benchmark ended"]),
    );
  });

  it("starts nothing without an approval", async () => {
    const { deps, server, run } = await world(() => false);
    await expect(run()).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringMatching(/was not run.*Nothing was changed\.$/),
      hint: expect.stringContaining("--approve "),
    });
    expect(server.calls).toEqual(["benchmark-look"]);
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
  });

  it("keeps the hash over a busier or emptier server, and tells it beside the plan", async () => {
    const { deps, server, options } = await world();
    const first = await offerBenchmark(deps, options);
    server.look = {
      loadavg: "1.90 1.30 0.20 3/250 999",
      meminfo:
        "MemTotal:        3911260 kB\nMemAvailable:     430000 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB",
      disk: "/dev/sda1 20064771072 80000000000",
    };
    const second = await offerBenchmark(deps, options);
    expect(second.file.hash).toBe(first.file.hash);
    expect(first.file.skippedNow).toEqual([]);
    expect(second.file.skippedNow.map((test) => test.code)).toContain("memory");
  });

  it("refuses beside another benchmark, and says which and until when", async () => {
    const { deps, server, run } = await world();
    server.refuses = { line: `running ba9876543210 ${BENCHMARK_START + 600}`, exitCode: 75 };
    const running = {
      what: "benchmark",
      runId: "ba9876543210",
      endsAt: "2026-12-24T12:10:00.000Z",
    };
    const error = await busy(run());
    expect(error.running).toEqual(running);
    expect(error.message).toContain("It should end at about 12:10 UTC. Nothing was changed.");
    expect(`${error.message} ${error.hint}`.match(/ba9876543210/g)).toHaveLength(2);
    expect(error.hint).toContain("--env staging");
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
  });

  it.each([
    ["held shop rotation abc", 76, "hold", /A credential rotation holds the app shop/],
    [`${BENCHMARK_START} busy shop`, 0, "app-command", /at work on the app shop/],
  ])("refuses beside what holds an app: %s", async (line, exitCode, what, message) => {
    const { server, run } = await world();
    server.refuses = { line, exitCode };
    const error = await busy(run());
    expect(error.running).toEqual({ what, app: "shop" });
    expect(error.message).toMatch(message);
  });

  it("refuses an id that ran already, with the command that fetches its report", async () => {
    const { server, run } = await world();
    server.refuses = { line: "used report", exitCode: 77 };
    const fetches = {
      message: expect.stringContaining(RUN),
      hint: expect.stringContaining(`\`opscrew benchmark --fetch ${RUN} --env staging\``),
    };
    await expect(run()).rejects.toMatchObject(fetches);
    // Its report was read: another computer has it, or this one.
    server.refuses = { line: "used", exitCode: 77 };
    const error = await run().catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(/no longer on the server/),
      hint: expect.stringContaining("without --run-id"),
    });
    expect((error as OpsCrewError).hint).not.toContain("--fetch");
    server.refuses = undefined;
    await run();
    server.refuses = { line: "used", exitCode: 77 };
    await expect(run()).rejects.toMatchObject(fetches);
  });

  it("keeps the run of each server until its report is fetched", async () => {
    const { deps, options } = await world();
    await writeArtifact("plan", deps.paths.files.plan, splitStagingPlan());
    const servers = { app: new BenchmarkTestServer(), data: new BenchmarkTestServer() };
    servers.data.look = { serverid: "f".repeat(32) };
    const on = (server: "app" | "data", runId: string): BenchmarkOptions => ({
      server,
      services: { ...options.services, remote: servers[server].remote, runId: () => runId },
    });
    for (const [server, runId] of [
      ["app", RUN],
      ["data", "ba9876543210"],
    ] as const) {
      servers[server].onRead = () => {
        servers[server].silent = 100;
      };
      const all = on(server, runId);
      await expect(runBenchmark(deps, await offerBenchmark(deps, all), all)).rejects.toThrow(
        /goes on there/,
      );
      servers[server].silent = 0;
      servers[server].onRead = () => {};
    }
    expect((await resumeBenchmark(deps, on("app", RUN)))?.report.runId).toBe(RUN);
    expect((await resumeBenchmark(deps, on("data", RUN)))?.report.runId).toBe("ba9876543210");
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
  });

  it("refuses while a service moves to another server", async () => {
    const { deps, server, options } = await world();
    const moving = DeployPlanSchema.parse({
      ...splitStagingPlan(),
      move: { service: "db", from: "app", to: "data", step: "started", copy: "dump" },
    });
    await writeArtifact("plan", deps.paths.files.plan, moving);
    const error = await busy(offerBenchmark(deps, options));
    expect(error.message).toMatch(/^db moves between the app's servers\./);
    expect(error.running.what).toBe("move");
    expect(server.calls).toEqual([]);
  });

  it("goes on over a connection that drops, and its computer finds it again after a longer one", async () => {
    const { deps, server, options, run } = await world();
    let reads = 0;
    server.onRead = () => {
      reads += 1;
      if (reads === 2) server.silent = 3;
    };
    expect((await run()).report.outcome).toBe("completed");
    expect(deps.reporter.text()).toContain("goes on without the connection");

    server.onRead = () => {
      server.silent = 100;
    };
    await expect(
      run({ services: { ...options.services, runId: () => "ba9876543210" } }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("The run goes on there"),
      hint: expect.stringContaining("--fetch ba9876543210"),
    });
    server.silent = 0;
    server.onRead = () => {};
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([
      { runId: "ba9876543210", server: "app" },
    ]);
    const resumed = await resumeBenchmark(deps, options);
    expect(resumed?.report).toMatchObject({ runId: "ba9876543210", outcome: "completed" });
    // Its figures stand beside those of the run before.
    expect(resumed?.report.figures[0]?.previous).toBeDefined();
    expect(await resumeBenchmark(deps, options)).toBeUndefined();
  });

  it("says so when a restart took the report", async () => {
    const { deps, server, options } = await world();
    await writeBenchmarkStore(deps.paths, {
      pending: [{ runId: RUN, server: "app" }],
      reports: [],
      rootImages: [],
    });
    expect(server.logs.size).toBe(0);
    expect(await resumeBenchmark(deps, options)).toBeUndefined();
    expect(deps.reporter.text()).toContain("no longer on the server");
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
  });

  it("stops at Ctrl+C, removes everything and still reports what it has", async () => {
    const { server, run } = await world();
    const controller = new AbortController();
    let reads = 0;
    server.onRead = () => {
      reads += 1;
      if (reads === 3) controller.abort();
    };
    const { report } = await run({ signal: controller.signal });
    expect(report).toMatchObject({
      outcome: "stopped",
      reason: { code: "asked" },
      cleanup: { complete: true },
    });
    expect(report.figures.length).toBeGreaterThan(0);
    expect(server.working).toBeUndefined();
  });

  it("removes what a cut-off start left", async () => {
    const { deps, server, options } = await world();
    const offer = await offerBenchmark(deps, options);
    server.silent = 1;
    await expect(runBenchmark(deps, offer, options)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
    });
    expect(server.calls.slice(-2)).toEqual(["benchmark-start", "benchmark-stop"]);
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
  });

  it("undoes a start whose answer was lost only while no test has begun", async () => {
    const { deps, server, options, run } = await world();
    server.cutStart = / tools /;
    // None of these asked M-Lab, so the day's four are still there.
    for (let n = 0; n < 5; n++) {
      await expect(run({ internet: true })).rejects.toMatchObject({
        hint: expect.stringContaining("try again"),
      });
      expect(server.working).toBeUndefined();
      expect(server.logs.size).toBe(0);
      expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
    }
    server.cutStart = / end /;
    const error = await run({ internet: true }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining(`The benchmark ${RUN} had begun, so OpsCrew stopped it`),
      hint: expect.stringContaining(`\`opscrew benchmark --fetch ${RUN} --env staging\``),
    });
    expect((error as OpsCrewError).hint).not.toContain("try again");
    expect(server.working).toBeUndefined();
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([{ runId: RUN, server: "app" }]);
    expect((await fetchBenchmark(deps, RUN, options)).report).toMatchObject({
      outcome: "stopped",
      reason: { code: "asked" },
    });
    // That one counts.
    for (let n = 0; n < 3; n++) await run({ internet: true }).catch(() => {});
    await expect(offerBenchmark(deps, { ...options, internet: true })).rejects.toThrow(/4 times/);
  });

  it("says that an id ran before when the answer to its second start was lost", async () => {
    const { deps, server, run } = await world();
    server.usedIds.add(RUN);
    server.refuses = { line: "", exitCode: 255 };
    // None of these asked M-Lab, so the day's four are still there.
    for (let n = 0; n < 5; n++) {
      const error = await run({ internet: true }).catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining("its report is no longer on the server"),
        hint: expect.stringContaining("without --run-id"),
      });
      expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
    }
  });

  it("tells how to go on when the server stays silent after the start", async () => {
    const { deps, server, options } = await world();
    const offer = await offerBenchmark(deps, options);
    server.silent = 100;
    const error = await runBenchmark(deps, offer, options).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      code: "COMMAND_FAILED",
      hint: expect.stringContaining(`--fetch ${RUN}`),
    });
    expect((error as OpsCrewError).hint).not.toContain("try again");
    expect((await readBenchmarkStore(deps.paths)).pending).toHaveLength(1);
  });

  it("removes the image it became root in, unless the server had it", async () => {
    const { deps, server, options, run } = await world();
    // The look needs no root, so a plan that nobody approves brings nothing.
    const offer = await offerBenchmark(deps, options);
    expect(server.images.size).toBe(0);
    await runBenchmark(deps, offer, options);
    expect(server.images.size).toBe(0);
    await endBenchmark(deps, undefined, options);
    expect(server.images.size).toBe(0);
    // Neither a start that was cut off nor one that was refused leaves it.
    const again = await offerBenchmark(deps, options);
    server.silent = 1;
    await expect(runBenchmark(deps, again, options)).rejects.toThrow();
    expect(server.images.size).toBe(0);
    server.refuses = { line: "held shop rotation abc", exitCode: 76 };
    await expect(run()).rejects.toThrow(/holds the app shop/);
    expect(server.images.size).toBe(0);
    server.refuses = undefined;
    server.images.add(SECOND_APP_ROOT_IMAGE);
    await run();
    await endBenchmark(deps, undefined, options);
    expect([...server.images]).toEqual([SECOND_APP_ROOT_IMAGE]);
  });

  it("removes the image it became root in after a longer cut, and from another computer", async () => {
    const { deps, server, options, run } = await world();
    const cut = async () => {
      let reads = 0;
      server.onRead = () => {
        reads += 1;
        if (reads === 2) server.silent = 100;
      };
      await expect(run()).rejects.toThrow(/goes on there/);
      server.silent = 0;
      server.onRead = () => {};
      // The run's own start brought it, and the run is still at work.
      expect(server.working).toBeDefined();
      expect([...server.images]).toEqual([SECOND_APP_ROOT_IMAGE]);
    };
    await cut();
    expect((await readBenchmarkStore(deps.paths)).rootImages).toEqual([ROOT_IMAGE]);
    expect((await resumeBenchmark(deps, options))?.report.outcome).toBe("completed");
    expect(server.images.size).toBe(0);
    expect((await readBenchmarkStore(deps.paths)).rootImages).toEqual([]);

    // Another computer knows only what the server says.
    await cut();
    const other = await world();
    await endBenchmark(other.deps, undefined, options);
    expect(server.images.size).toBe(0);
    // This one finds the report there, and it goes with the image it takes.
    expect((await resumeBenchmark(deps, options))?.report.outcome).toBe("stopped");
    expect(server.images.size).toBe(0);
    expect((await readBenchmarkStore(deps.paths)).rootImages).toEqual([]);
  });

  it("removes the image also when the server lost the run, and tries again after a cut", async () => {
    const { deps, server, options } = await world();
    server.images.add(SECOND_APP_ROOT_IMAGE);
    const lost = {
      pending: [{ runId: RUN, server: "app" }],
      reports: [],
      rootImages: [ROOT_IMAGE],
    };
    await writeBenchmarkStore(deps.paths, lost);
    server.keepsImages = true;
    expect(await resumeBenchmark(deps, options)).toBeUndefined();
    expect(server.images.size).toBe(1);
    expect((await readBenchmarkStore(deps.paths)).rootImages).toEqual([ROOT_IMAGE]);
    server.keepsImages = false;
    await endBenchmark(deps, undefined, options);
    expect(server.images.size).toBe(0);
    expect((await readBenchmarkStore(deps.paths)).rootImages).toEqual([]);
  });

  it("leaves an image it was told of for another server or another version", async () => {
    const { deps, server, options } = await world();
    const older = `docker.io/library/caddy@sha256:${"1".repeat(64)}`;
    const elsewhere = { ...ROOT_IMAGE, host: hostKey("another server") };
    const keep = (...rootImages: RootImageNote[]) =>
      writeBenchmarkStore(deps.paths, { pending: [], reports: [], rootImages });
    // Both were on this server before: the notes are of another server.
    server.images.add(SECOND_APP_ROOT_IMAGE).add(older);
    await keep(elsewhere, { ...elsewhere, image: older });
    await endBenchmark(deps, undefined, options);
    expect([...server.images]).toEqual([SECOND_APP_ROOT_IMAGE, older]);
    expect((await readBenchmarkStore(deps.paths)).rootImages).toEqual([]);
    // An earlier OpsCrew version brought its own image to this one.
    await keep({ ...ROOT_IMAGE, image: older });
    await endBenchmark(deps, undefined, options);
    expect([...server.images]).toEqual([SECOND_APP_ROOT_IMAGE]);
    expect((await readBenchmarkStore(deps.paths)).rootImages).toEqual([]);
  });

  it("asks M-Lab at most four times a day", async () => {
    const { deps, run } = await world();
    for (let n = 0; n < 4; n++) {
      const { report } = await run({ internet: true });
      expect(report.internet.measured).toBe(true);
    }
    await expect(run({ internet: true })).rejects.toThrow(/4 times in the last 24 hours/);
    expect((await run()).report.outcome).toBe("completed");

    // Another app on this computer counts for the same server, and not for another one.
    const other = await world();
    const paths = { ...other.deps.paths, homeDir: deps.paths.homeDir };
    const offer = () =>
      offerBenchmark({ ...other.deps, paths }, { ...other.options, internet: true });
    await expect(offer()).rejects.toThrow(/of this server was measured 4 times/);
    other.server.look = { serverid: "f".repeat(32) };
    expect((await offer()).file.internet).toBeDefined();
  });

  it("doesn't count an internet test that never began", async () => {
    const { server, run } = await world();
    server.refuses = { line: "held shop rotation abc", exitCode: 76 };
    for (let n = 0; n < 5; n++) {
      await expect(run({ internet: true })).rejects.toThrow(/holds the app shop/);
    }
  });

  it("compares with a report the user gives, only of the same server", async () => {
    const { report: before } = await (await world()).run();
    const { run } = await world();
    const previous = { ...before, runId: "ba9876543210" };
    expect((await run({ previous })).report.figures[0]?.previous?.value).toBe(
      before.figures[0]?.value,
    );
    await expect(run({ previous: { ...previous, serverId: "f".repeat(32) } })).rejects.toThrow(
      /is of another server/,
    );
  });
});

describe("a benchmark nobody waits for", () => {
  it("is left at work once it began, and is followed by its record afterwards", async () => {
    const { deps, server, options } = await world();
    const offer = await offerBenchmark(deps, options);
    const { totalSeconds, maxSeconds } = offer.file;
    const at = (seconds: number) => new Date((BENCHMARK_START + seconds) * 1000).toISOString();
    expect(await launchBenchmark(deps, offer, options)).toEqual({
      started: {
        runId: RUN,
        planHash: offer.file.hash,
        startedAt: at(0),
        endsAt: at(totalSeconds),
        latestEnd: at(maxSeconds),
      },
    });
    expect(server.working?.run).toBe(RUN);
    expect(server.calls).not.toContain("benchmark-stop");
    // The run removes the image too; this computer has no more use for it.
    expect(server.images.size).toBe(0);
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([{ runId: RUN, server: "app" }]);
    await busy(fetchBenchmark(deps, RUN, options));
    expect((await resumeBenchmark(deps, options))?.report).toMatchObject({
      runId: RUN,
      outcome: "completed",
    });
  });

  it("is never called started when the server's part is over or never began", async () => {
    for (const lines of [
      ["start", "stopped memory", "cleaned", "done"],
      ["stopped folder", "cleaned", "done"],
    ]) {
      const { deps, server, options } = await world();
      server.change = () => lines.map((line) => `${BENCHMARK_START} ${line}`);
      const result = await launchBenchmark(deps, await offerBenchmark(deps, options), options);
      expect(result).toMatchObject({
        report: { outcome: /memory/.test(lines[1] ?? "") ? "stopped" : "failed" },
      });
      expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
    }
    // Its log says that it began, and the unit is gone by the next look.
    const { deps, server, options } = await world();
    server.onRead = () => {
      server.onRead = () => {};
      server.gone = true;
    };
    const result = await launchBenchmark(deps, await offerBenchmark(deps, options), options);
    expect(result).toHaveProperty("report");
  });

  it("refuses beside another one, and says so when the server goes silent", async () => {
    const { deps, server, options } = await world();
    server.refuses = { line: `running ba9876543210 ${BENCHMARK_START + 600}`, exitCode: 75 };
    const offer = await offerBenchmark(deps, options);
    const store = await readBenchmarkStore(deps.paths);
    const pending = [{ runId: "ba9876543210", server: "app" }];
    await writeBenchmarkStore(deps.paths, { ...store, pending });
    expect((await busy(launchBenchmark(deps, offer, options))).running.runId).toBe("ba9876543210");
    // The one at work keeps its record here.
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual(pending);
    server.refuses = undefined;
    server.onRead = () => {
      server.silent = 100;
    };
    // The first reading still answers; that the run is at work can't be confirmed any more.
    await expect(
      launchBenchmark(deps, await offerBenchmark(deps, options), options),
    ).rejects.toMatchObject({ hint: expect.stringContaining(`--fetch ${RUN}`) });
  });

  it("keeps a finished run's record and report when the same id is started again", async () => {
    const { deps, server, options } = await world();
    const launch = async () => launchBenchmark(deps, await offerBenchmark(deps, options), options);
    expect(await launch()).toHaveProperty("started");
    // It is through, and nobody fetched its report yet.
    server.working = undefined;
    const pending = [{ runId: RUN, server: "app" }];
    server.refuses = { line: "used report", exitCode: 77 };
    await expect(launch()).rejects.toMatchObject({
      hint: expect.stringContaining(`--fetch ${RUN}`),
    });
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual(pending);
    // The connection drops at the start, so OpsCrew removes what that may have left.
    const offer = await offerBenchmark(deps, options);
    server.silent = 1;
    await expect(launchBenchmark(deps, offer, options)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
    });
    expect(server.calls.at(-1)).toBe("benchmark-stop");
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual(pending);
    expect((await resumeBenchmark(deps, options))?.report).toMatchObject({
      runId: RUN,
      outcome: "completed",
    });
  });

  it("asks again when the server doesn't answer whether the run is at work", async () => {
    const { deps, server, options } = await world();
    server.onRead = () => {
      server.silent = 2;
    };
    const waits: number[] = [];
    const services = {
      ...options.services,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
    };
    const all = { ...options, services };
    expect(await launchBenchmark(deps, await offerBenchmark(deps, all), all)).toHaveProperty(
      "started",
    );
    expect(waits).toEqual([15_000, 15_000]);
    expect(server.calls.filter((call) => call === "benchmark-read")).toHaveLength(1);
  });

  it("stops the run on Ctrl+C while it asks whether the run is at work", async () => {
    const { deps, server, options } = await world();
    const controller = new AbortController();
    const remote = (host: string): RemoteExec => {
      const exec = server.remote(host);
      return {
        ...exec,
        run: async (command, more) => {
          const result = await exec.run(command, more);
          if (server.calls.at(-1) === "benchmark-running") controller.abort();
          return result;
        },
      };
    };
    const all = {
      ...options,
      services: { ...options.services, remote },
      signal: controller.signal,
    };
    expect(await launchBenchmark(deps, await offerBenchmark(deps, all), all)).toMatchObject({
      report: { runId: RUN, outcome: "stopped", reason: { code: "asked" } },
    });
    expect(server.working).toBeUndefined();
  });
});

describe("the user's own server", () => {
  it("needs a login that becomes root, before anything is asked", async () => {
    const deps = await createTestPhaseDeps({ runner: ownRunner(), clock });
    await recordOwnServer(deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "me",
      agent: true,
      hostKey: ED25519_FINGERPRINT,
    });
    const offer = (login: "docker" | "sudo" | "root") =>
      offerBenchmark(deps, { services: { remote: new BenchmarkTestServer(login).remote } });
    await expect(offer("docker")).rejects.toThrow(/can't run sudo without a password/);
    expect((await offer("sudo")).file.tests.length).toBeGreaterThan(0);
    expect((await offer("root")).file.tests.length).toBeGreaterThan(0);
  });

  it("says that the server is out of reach, not that its login may not become root", async () => {
    const { deps, server, options } = await world();
    server.closed = true;
    const commands = [
      () => offerBenchmark(deps, options),
      () => endBenchmark(deps, undefined, options),
    ];
    for (const command of commands) {
      const error = await command().catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({
        code: "COMMAND_FAILED",
        hint: expect.stringContaining("reachable over SSH"),
      });
      expect((error as OpsCrewError).message).not.toMatch(/root|sudo/);
    }
  });
});

describe("a run started on another computer", () => {
  it("is fetched by its id once it is through, and refused until then", async () => {
    const first = await world();
    const { server, options } = first;
    server.onRead = () => {
      server.silent = 100;
    };
    await expect(first.run()).rejects.toThrow(/goes on there/);
    server.silent = 0;
    server.onRead = () => {};

    const { deps } = await world();
    const error = await busy(fetchBenchmark(deps, RUN, options));
    expect(error.running).toMatchObject({ what: "benchmark", runId: RUN });
    expect(error.message).toMatch(/It should end /);
    expect(error.hint).toContain(`\`opscrew benchmark --stop ${RUN} --env staging\``);
    // It is through by now.
    server.working = undefined;
    const { report } = await fetchBenchmark(deps, RUN, options);
    expect(report).toMatchObject({ runId: RUN, outcome: "completed" });
    // Fetched, it is on this computer, and no longer on the server.
    expect(server.logs.size).toBe(0);
    expect((await fetchBenchmark(deps, RUN, options)).report).toEqual(report);
    await expect(fetchBenchmark(first.deps, RUN, options)).rejects.toMatchObject({
      code: "BENCHMARK_REPORT_MISSING",
      // The hosted dashboard reads this very sentence as well as the code.
      message: expect.stringContaining(`The server has no report of a benchmark ${RUN}.`),
    });
  });

  it("keeps its report when the same id is started here and that start is cut off", async () => {
    const first = await world();
    const { server, options } = first;
    await launchBenchmark(first.deps, await offerBenchmark(first.deps, options), options);
    server.working = undefined;
    const { deps } = await world();
    const offer = await offerBenchmark(deps, options);
    server.silent = 1;
    await expect(launchBenchmark(deps, offer, options)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
    });
    expect((await fetchBenchmark(deps, RUN, options)).report.outcome).toBe("completed");
  });

  it("goes on when a second job with the same id has its start cut off", async () => {
    const first = await world();
    const { server, options } = first;
    const { deps } = await world();
    const offer = await offerBenchmark(deps, options);
    await launchBenchmark(first.deps, await offerBenchmark(first.deps, options), options);
    server.silent = 1;
    const error = await busy(launchBenchmark(deps, offer, options));
    expect(error.running).toMatchObject({ what: "benchmark", runId: RUN });
    expect(server.working?.run).toBe(RUN);
    expect((await readBenchmarkStore(deps.paths)).pending).toEqual([]);
  });

  it("is reported as cut off when it died without its last words", async () => {
    const { deps, server, options } = await world();
    await launchBenchmark(deps, await offerBenchmark(deps, options), options);
    // Killed right after it began: its log goes no further, and nothing is at work.
    server.working = undefined;
    server.logs.set(RUN, (server.logs.get(RUN) ?? []).slice(0, 2));
    const other = await world();
    const { report } = await fetchBenchmark(other.deps, RUN, options);
    expect(report).toMatchObject({ outcome: "failed", reason: { code: "interrupted" } });
  });

  it("is stopped by its id, and no other one is", async () => {
    const { deps, server, options } = await world();
    server.working = { run: RUN, written: 1, ends: BENCHMARK_START + 300 };
    const error = await busy(endBenchmark(deps, "ba9876543210", options));
    expect(error.running.runId).toBe(RUN);
    expect(server.working).toBeDefined();
    expect(await endBenchmark(deps, RUN, options)).toMatchObject({
      runId: RUN,
      removal: { found: true, clean: true },
    });
    expect((await endBenchmark(deps, undefined, options)).removal.found).toBe(false);
  });

  it("takes an id as the plan names it, and nothing else", () => {
    expect(parseRunId(` ${RUN.toUpperCase()} `)).toBe(RUN);
    expect(() => parseRunId("../x")).toThrow(/no id of a benchmark/);
  });
});
