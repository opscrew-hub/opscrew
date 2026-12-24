/**
 * The service benchmarks for real (feature 106, T10602): GitHub's own machine is the server, with
 * its systemd and its Docker. Each kind runs as a benchmark of its own: the plan made by the table,
 * the runner, the tool's own output, and the figures the table reads from it.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  type BenchmarkEvent,
  BenchmarkPlanSchema,
  benchmarkPlanHash,
  packagesFor,
  readBenchmark,
  startBenchmark,
  stopBenchmark,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { IMAGES, serviceSpec, TOOLS, toolDownloadUrl } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { type BenchmarkedService, SERVICE_BENCHMARKS, serviceTestOf } from "../services";

const output = (command: string): string =>
  spawnSync("sh", ["-c", command], { encoding: "utf8" }).stdout.trim();

/** Why these tests can't run here, if they can't. */
export const skipReason =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run"
    : process.env.GITHUB_ACTIONS !== "true" && process.env.OPSCREW_BENCHMARK_HOST !== "1"
      ? "it needs a machine that may be used up (GitHub's, or OPSCREW_BENCHMARK_HOST=1)"
      : !existsSync("/run/systemd/system") || output("sudo -n docker info && echo yes") === ""
        ? "it needs systemd, Docker and sudo without a password"
        : undefined;

export const thisMachine: RemoteExec = {
  host: "this machine",
  run: (command, options = {}) =>
    new Promise((resolve) => {
      const child = spawn("sh", ["-c", command], { stdio: "pipe" });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => {
        stdout += data;
      });
      child.stderr.on("data", (data) => {
        stderr += data;
      });
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
      child.on("close", (code) =>
        resolve({ exitCode: code ?? 255, stdout, stderr, timedOut: false }),
      );
    }),
};

/** Runs the benchmark of each of `services` and checks that it gives every figure and ends clean. */
export function measuresServices(services: readonly BenchmarkedService[]): void {
  if (skipReason) console.warn(`[agents] skipping the services' benchmarks: ${skipReason}`);
  describe.skipIf(skipReason !== undefined)("the benchmark of", () => {
    it.each(services)("$kind $name", async (service) => {
      const test = serviceTestOf("service", service);
      const plan = BenchmarkPlanSchema.parse({
        kind: "benchmark",
        version: 1,
        server: {
          id: null,
          name: "app",
          model: "GitHub",
          cores: 2,
          memoryMb: 8192,
          arch: process.arch === "arm64" ? "arm64" : "amd64",
          virtualization: "kvm",
        },
        app: null,
        environment: "prod",
        slower: [],
        mode: "docker",
        tools: {
          image: IMAGES.debianBookwormSlim.ref,
          packages: packagesFor([test]),
          downloads: [
            {
              name: "oha",
              version: TOOLS.oha.version,
              url: toolDownloadUrl("oha", process.arch === "arm64" ? "arm64" : "amd64"),
              sha256: TOOLS.oha.sha256[process.arch === "arm64" ? "arm64" : "amd64"],
            },
          ],
          seconds: 60,
        },
        apps: [],
        units: [],
        limits: { minAvailableMb: 200, minFreeDiskMb: 2048, maxMemoryPressure: 60 },
        totalSeconds: 300,
        maxSeconds: 900,
        tests: [test],
      });
      const run = Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join(
        "",
      );
      expect(
        await startBenchmark(thisMachine, { plan, run, approvedHash: benchmarkPlanHash(plan) }),
      ).toEqual({ started: true });
      const events: BenchmarkEvent[] = [];
      for (let from = 1, going = true; going; ) {
        const reading = await readBenchmark(thisMachine, run, from);
        events.push(...reading.events);
        from = reading.next;
        going = reading.state === "working";
      }
      expect(await stopBenchmark(thisMachine, { forget: run })).toEqual({
        found: false,
        clean: true,
      });
      const at = (event: string) => events.find((e) => e.event === event)?.at ?? 0;
      console.log(
        `${service.kind}: ${at("end") - at("begin")} s; ready after ${JSON.stringify(events.find((e) => e.event === "ready"))}`,
      );
      const entry = SERVICE_BENCHMARKS[service.kind];
      const found = new Set<string>();
      for (const event of events) {
        if (event.event !== "result") {
          console.log(JSON.stringify(event).slice(0, 4000));
          continue;
        }
        if (event.run === 1) console.log(`== ${event.step}\n${event.output.slice(0, 6000)}`);
        const readings = entry.read[event.step]?.(event.output) ?? [];
        console.log(`-- ${event.step} ${event.run}: ${JSON.stringify(readings)}`);
        for (const reading of readings) found.add(reading.figure);
      }
      expect(
        events.filter((e) => ["failed", "skipped", "stopped", "left"].includes(e.event)),
      ).toEqual([]);
      expect([...found].sort()).toEqual(Object.keys(entry.figures).sort());
      expect(events.filter((e) => e.event === "result")).toHaveLength(
        test.steps.reduce((sum, step) => sum + (step.measures ? step.repeat : 0), 0),
      );
    }, 900_000);
  });
}

/** A service with the memory limit design gives it by default. */
export const byDefault = (kind: BenchmarkedService["kind"]): BenchmarkedService => ({
  kind,
  name: kind === "postgres" ? "db" : kind,
  memoryMb: serviceSpec(kind).memory.defaultMb,
});
