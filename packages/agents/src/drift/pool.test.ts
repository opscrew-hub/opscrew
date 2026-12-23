import { describe, expect, it } from "vitest";
import type { PoolTokenReprobeResult } from "../provision/autoscale-pool";
import { testPlan } from "../testing";
import { containerDifferences } from "./host";
import { poolProjectDrift } from "./pool";

const envVar = "OPSCREW_CONTROLLER_TOKEN";
const failed = (names: string[], named: number): PoolTokenReprobeResult => {
  const foreignResources = names.map((name, i) => ({ kind: "server" as const, id: `${i}`, name }));
  return {
    status: "failed",
    envVar,
    probe: { ok: false, foreignResources },
    detail: `The token can reach resources outside the pool: ${foreignResources
      .slice(0, named)
      .map((r) => `${r.kind} "${r.name}" (id ${r.id})`)
      .join(", ")}.`,
  };
};

describe("poolProjectDrift", () => {
  it("says nothing without a pool", () => {
    expect(poolProjectDrift(undefined, "")).toEqual({ notes: [] });
  });

  it("notes a project that holds only the pool, and one it could not read", () => {
    const ok = { status: "ok", envVar, probe: { ok: true, foreignResources: [] } } as const;
    expect(poolProjectDrift(ok, " --env dev").notes).toEqual([
      "The pool's project holds nothing outside this app's pool. `opscrew status --env dev` says how many of its servers run.",
    ]);
    expect(
      poolProjectDrift({ status: "skipped", envVar, reason: "The token is not set." }, ""),
    ).toEqual({ notes: ["The token is not set."] });
    expect(
      poolProjectDrift({ status: "error", envVar, detail: "The provider is down." }, ""),
    ).toEqual({ notes: ["The provider is down."] });
  });

  it("names everything else in the project, also what the provider's words leave out", () => {
    const one = poolProjectDrift(failed(["other"], 1), "").difference;
    expect(one).toMatchObject({ area: "autoscale-pool", restoredByProvision: false });
    expect(one?.detail).toBe(
      'The token can reach resources outside the pool: server "other" (id 0). Remove the foreign resource(s) from the pool project or rotate the token with `opscrew rotate controller-token`.',
    );
    const two = poolProjectDrift(failed(["first", "second"], 1), "").difference;
    expect(two?.detail).toContain(
      'In the pool\'s project but not the pool\'s: server "first" (id 0), server "second" (id 1).',
    );
  });
});

describe("containerDifferences with autoscaled web copies", () => {
  const plan = testPlan({ deployed: true });
  const copies = {
    ...plan,
    app: { ...plan.app, servers: ["web2"] },
    scaling: { autoscale: { statelessCopies: ["web2"] } },
  } as unknown as typeof plan;
  const containers = [
    { name: "shop-app-1", running: false },
    { name: "shop-app-proxy-1", running: true },
  ];
  const stopped = (of: typeof plan) =>
    containerDifferences(of, containers, true, "web2")
      .map((d) => d.detail)
      .filter((detail) => detail.includes("stopped"));

  it("doesn't report a web copy the autoscaler stopped, and still one it doesn't scale", () => {
    expect(stopped(copies)).toEqual([]);
    expect(stopped({ ...copies, scaling: undefined } as unknown as typeof plan)).toEqual([
      "shop-app-1 is stopped.",
    ]);
  });
});
