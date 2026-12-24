/** What advise says about a benchmark (feature 106, FR-10611), at each threshold's edge. */
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { benchmarkReport, testPlan } from "../../testing";
import { ids, readingsOf, texts, validated, withDataServer } from "./__fixtures__/rule-readings";
import { benchmarkRules } from "./benchmark";

const rules = validated(benchmarkRules);
const plan = testPlan({ deployed: true });
const own: DeployPlan = {
  ...plan,
  target: {
    provider: "own",
    mode: "vps-compose",
    arch: "amd64",
    access: "public",
    edge: "caddy",
    caddyMemoryMb: 64,
  },
} as DeployPlan;

const advise = (
  figures: Parameters<typeof benchmarkReport>[0],
  o: { plan?: DeployPlan; server?: string; steal?: number | null } = {},
) =>
  rules(
    readingsOf(o.plan ?? plan, {
      benchmarks: {
        [o.server ?? "app"]: benchmarkReport(figures, { stealPercent: o.steal ?? 0 }),
      },
    }),
  );

describe("benchmarkRules", () => {
  it("says nothing without a benchmark, or with a good one", () => {
    expect(rules(readingsOf(plan))).toEqual([]);
    expect(
      advise({ "disk.synced-write": 100, "cpu-one.rate": 1000, "wake.worst": 900_000 }),
    ).toEqual([]);
  });

  it("proposes a faster disk where a database waits for it", () => {
    const [proposal, ...more] = advise({ "disk.synced-write": 99.4 });
    expect(more).toEqual([]);
    expect(proposal).toMatchObject({
      id: "size.app.slow-disk",
      category: "size",
      urgency: "when-convenient",
      server: "app",
      apply: { kind: "manual", text: expect.stringContaining("opscrew/plan.yaml") },
    });
    expect(proposal?.reasons[0]?.basis).toEqual({
      kind: "one-reading",
      at: "2026-12-24T12:00:00.000Z",
    });
    expect(texts(proposal)).toContain("[99 per second]");
    // The user's own server has no other type to choose.
    expect(advise({ "disk.synced-write": 50 }, { plan: own })[0]?.apply).toMatchObject({
      text: expect.stringContaining("Put the server's data on a local SSD"),
    });
  });

  it("names the disk only of the server the database is on", () => {
    const moved = withDataServer(plan);
    expect(advise({ "disk.synced-write": 50 }, { plan: moved })).toEqual([]);
    expect(ids(advise({ "disk.synced-write": 50 }, { plan: moved, server: "data" }))).toEqual([
      "size.data.slow-disk",
    ]);
    const without = { ...plan, services: [] };
    expect(advise({ "disk.synced-write": 50 }, { plan: without })).toEqual([]);
  });

  it("names stolen CPU time only above the run's own spread, and above 2 %", () => {
    // 950 to 1050 around 1000 is a spread of 10 %.
    const spread = { "cpu-one.rate": [950, 1000, 1050] as [number, number, number] };
    expect(advise(spread, { steal: 10 })).toEqual([]);
    expect(ids(advise(spread, { steal: 10.1 }))).toEqual(["size.app.cpu-steal"]);
    expect(advise({ "cpu-one.rate": 1000 }, { steal: 2 })).toEqual([]);
    expect(texts(advise({ "cpu-one.rate": 1000 }, { steal: 2.1 })[0])).toContain("[2.1 %]");
    expect(advise({ "cpu-one.rate": 1000 }, { steal: null })).toEqual([]);
  });

  it("names what a benchmark that was cut off left, with the command that removes it", () => {
    const left = rules(readingsOf(plan, { benchmarkLeftovers: ["app"], flags: " --env staging" }));
    expect(left).toMatchObject([
      {
        id: "upkeep.app.benchmark-left",
        category: "upkeep",
        urgency: "when-convenient",
        server: "app",
        apply: { kind: "command", command: "opscrew benchmark --stop --env staging" },
      },
    ]);
    const data = rules(readingsOf(withDataServer(plan), { benchmarkLeftovers: ["data"] }));
    expect(data[0]?.apply).toMatchObject({
      command: "opscrew benchmark --stop --server-name data",
    });
  });

  it("names a game's missed steps, from the wake-ups or from the game itself", () => {
    const game = { ...plan, gameServer: { runtime: "linuxgsm", linuxgsm: {} } } as DeployPlan;
    // No game there: a late wake-up is nobody's step.
    expect(advise({ "wake.worst": 60_000 })).toEqual([]);
    expect(advise({ "wake.worst": 49_999 }, { plan: game })).toEqual([]);
    const [late] = advise({ "wake.worst": 60_000 }, { plan: game });
    expect(late?.id).toBe("size.app.game-steps");
    expect(texts(late)).toContain("[60 ms]");
    // The benchmark tests a game only where one runs.
    expect(advise({ "game.idle-p99": 10, "game.busy-p99": 59 })).toEqual([]);
    expect(texts(advise({ "game.idle-p99": 10, "game.busy-p99": 60 })[0])).toContain(
      "[60 ms instead of 10 ms]",
    );
  });
});
