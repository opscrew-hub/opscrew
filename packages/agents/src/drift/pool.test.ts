import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { containerDifferences } from "./host";
import { poolProjectDrift } from "./pool";

describe("poolProjectDrift", () => {
  it("says nothing without a pool", () => {
    expect(poolProjectDrift(undefined, "")).toEqual({ notes: [] });
  });

  it("notes a project that holds only the pool, and one it could not read", () => {
    const ok = { status: "ok", place: "project" } as const;
    expect(poolProjectDrift(ok, " --env dev").notes).toEqual([
      "The pool's project holds nothing outside this app's pool. `opscrew status --env dev` says how many of its servers run.",
    ]);
    expect(poolProjectDrift({ status: "skipped", reason: "The token is not set." }, "")).toEqual({
      notes: ["The token is not set."],
    });
    expect(poolProjectDrift({ status: "error", detail: "The provider is down." }, "")).toEqual({
      notes: ["The provider is down."],
    });
  });

  it("says what else the provider named in the project, and what to do", () => {
    const detail = 'The token can reach resources outside the pool: server "other" (id 0).';
    const { difference } = poolProjectDrift({ status: "failed", detail, place: "project" }, "");
    expect(difference).toMatchObject({ area: "autoscale-pool", restoredByProvision: false });
    expect(difference?.detail).toBe(
      'The token can reach resources outside the pool: server "other" (id 0). Remove the foreign resource(s) from the pool project or rotate the token with `opscrew rotate controller-token`.',
    );
  });

  it("uses account phrasing when place is account (Linode)", () => {
    expect(poolProjectDrift({ status: "ok", place: "account" }, "").notes).toEqual([
      "The pool's account holds nothing outside this app's pool. `opscrew status` says how many of its servers run.",
    ]);
    const detail = 'The token reaches Linode "other" (id 12).';
    const { difference } = poolProjectDrift({ status: "failed", detail, place: "account" }, "");
    expect(difference?.detail).toBe(
      'The token reaches Linode "other" (id 12). Remove the foreign resource(s) from the pool account or rotate the token with `opscrew rotate controller-token`.',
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
      "shop-app-1 is stopped. Start the app with `opscrew start`.",
    ]);
  });
});
