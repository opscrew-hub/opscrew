/** The commands that don't run beside a benchmark (feature 106, FR-10608). */
import { resolveProjectPaths } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runMove } from "../move";
import { requireNoDeployRunning } from "../rollback/server";
import {
  DATA_IPV4,
  fakeRuns,
  snapshotWorld,
  splitStagingPlan,
} from "../snapshot/__fixtures__/world";
import { restoreSnapshot } from "../snapshot/restore";
import { takeSnapshot } from "../snapshot/take";
import { BENCHMARK_START, BenchmarkTestServer, testPlan } from "../testing";
import { refuseBesideBenchmark, ServerBusyError } from "./refusal";

const RUN = "0123456789ab";
const clock = { now: () => new Date(BENCHMARK_START * 1000) };

/** A split app: its own server is idle, and a benchmark is at work on the one of its database. */
async function world() {
  const { deps, plan, handler } = await snapshotWorld(splitStagingPlan(), { clock });
  // Beside prod, so that a command has to name its environment.
  const prod = resolveProjectPaths(deps.paths.root, { env: {} });
  await writeArtifact("plan", prod.files.plan, testPlan());
  const servers = { app: new BenchmarkTestServer(), data: new BenchmarkTestServer() };
  servers.data.working = { run: RUN, written: 1, ends: BENCHMARK_START + 360 };
  const remote = (host: string) => (host === DATA_IPV4 ? servers.data : servers.app).remote(host);
  return { deps, plan, handler, servers, services: { remote, github: fakeRuns() } };
}

type World = Awaited<ReturnType<typeof world>>;

describe("beside a benchmark", () => {
  it.each<[string, (w: World) => Promise<unknown>]>([
    ["take a snapshot", ({ deps, services }) => takeSnapshot(deps, { services })],
    ["restore a snapshot", ({ deps, services }) => restoreSnapshot(deps, "s1", { services })],
    [
      "roll back",
      ({ deps, plan, services }) =>
        requireNoDeployRunning(
          {
            deps,
            plan,
            services: { remote: services.remote },
            options: {},
            environment: "staging",
            flags: "",
            command: "opscrew rollback",
          },
          { api: services.github, owner: "acme", repo: "shop" } as never,
        ),
    ],
    [
      "move db between servers",
      ({ deps, plan, services }) =>
        runMove(deps, {
          plan: DeployPlanSchema.parse({
            ...plan,
            move: { service: "db", from: "app", to: "data", step: "started", copy: "dump" },
          }),
          services: { remote: services.remote },
        }),
    ],
  ])("OpsCrew does not %s, and says until when", async (what, act) => {
    const w = await world();
    const error = await act(w).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ServerBusyError);
    const busy = error as ServerBusyError;
    expect(busy.code).toBe("PHASE_PRECONDITION");
    expect(busy.message).toBe(
      `The benchmark ${RUN} is at work on the server, so OpsCrew does not ${what} now. It should end at about 12:06 UTC. Nothing was changed.`,
    );
    // The command works as it stands: this environment, and the server the benchmark is on.
    expect(busy.hint).toContain(
      `\`opscrew benchmark --stop ${RUN} --server-name data --env staging\``,
    );
    expect(busy.running).toEqual({
      what: "benchmark",
      runId: RUN,
      endsAt: "2026-12-24T12:06:00.000Z",
    });
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.data.calls).toEqual(["benchmark-running"]);
  });

  it("lets a command go on when the server doesn't answer, or there is no server", async () => {
    const { deps, plan, servers, services } = await world();
    servers.data.silent = 1;
    await refuseBesideBenchmark(deps, plan, "take a snapshot", { services });
    servers.data.silent = 0;
    servers.app.calls.length = 0;
    const local = { ...plan, servers: undefined, target: { provider: "localhost" } } as DeployPlan;
    await refuseBesideBenchmark(deps, local, "take a snapshot", { services });
    expect(servers.app.calls).toEqual([]);
  });
});
