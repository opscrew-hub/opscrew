/**
 * Advise's rules on what autoscaling and a canary left (100, T10010): at its most copies for long,
 * never used, refusing for long, and a canary nobody promoted or aborted.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { ControllerStateSummary } from "../../status/controllers";
import { testPlan } from "../../testing";
import type { AutoscalerReading } from "../types";
import { AT, afterAt, ids, readingsOf, texts, validated } from "./__fixtures__/rule-readings";
import { autoscalingRules } from "./autoscaling";

const rules = validated(autoscalingRules);
const base = testPlan({ deployed: true });

/** The example with its web process and worker `jobs` autoscaled on up to three servers. */
function scaledPlan(o: { stops?: boolean } = {}): DeployPlan {
  const kept = {
    poolMode: "kept",
    cooldownSeconds: 300,
    allowScaleInRemoval: o.stops ?? true,
    monthlyBudgetCap: { amount: 50, currency: "EUR" },
  };
  return {
    ...base,
    app: { ...base.app, servers: ["web2", "web3"] },
    processes: {
      ...base.processes,
      workers: [
        {
          name: "jobs",
          command: "node worker.js",
          source: "user",
          count: 1,
          single: false,
          stopGraceSeconds: 30,
          memoryMb: 256,
          enabled: true,
          servers: ["web2"],
        },
      ],
    },
    scaling: {
      canary: { enabled: true },
      autoscale: {
        ...kept,
        statelessCopies: ["web2", "web3"],
        minCopies: 1,
        maxCopies: 3,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 30 }],
      },
      workerAutoscale: {
        ...kept,
        workers: [
          {
            worker: "jobs",
            copies: ["web2"],
            minCopies: 1,
            maxCopies: 2,
            allowScaleInRemoval: true,
            backlog: { unit: "jobs", scaleOutAbove: 100, scaleInBelow: 10 },
          },
        ],
      },
    },
  } as unknown as DeployPlan;
}

function reading(
  controller: Partial<ControllerStateSummary> = {},
  o: Partial<AutoscalerReading> = {},
): AutoscalerReading {
  return {
    at: AT,
    controller: {
      controller: "autoscale",
      state: "armed",
      armed: true,
      paused: false,
      recentActions: [],
      ...controller,
    },
    ...o,
  };
}

const found = (autoscaler: AutoscalerReading, plan = scaledPlan()) =>
  rules(readingsOf(plan, { autoscaler }));

describe("autoscalingRules", () => {
  it("proposes nothing for an app without autoscaling or a canary", () => {
    expect(rules(readingsOf(base))).toEqual([]);
  });

  it("says when autoscaling stayed at its most copies for a day", () => {
    const active = { activeCopies: ["web2", "web3"], lastScaleAt: afterAt(-2) };
    const [most] = found(reading(active));
    expect(most).toMatchObject({
      id: "size.app.autoscale-at-most",
      category: "size",
      urgency: "soon",
      server: "app",
      title: "Let autoscaling run more than 3 copies of the web process",
      apply: { kind: "manual", text: expect.stringContaining("raise `maxCopies`") },
    });
    expect(texts(most)).toContain(
      "Autoscaling runs every copy of the web process it may (3), and hasn't stopped one since 2026-11-03 10:00 UTC [for 48 hours]",
    );
    expect(texts(most)).toContain("cpu_percent above 70");
    // Not after an hour, nor with a copy left to start.
    expect(found(reading({ ...active, lastScaleAt: afterAt(-1 / 24) }))).toEqual([]);
    expect(found(reading({ ...active, activeCopies: ["web2"] }))).toEqual([]);
  });

  it("says nothing of the load when its recipe never lets it stop a copy", () => {
    const [most] = found(
      reading({ activeCopies: ["web2", "web3"], lastScaleAt: afterAt(-2) }),
      scaledPlan({ stops: false }),
    );
    expect(most).toMatchObject({
      id: "size.app.autoscale-at-most",
      urgency: "when-convenient",
      title: "Let autoscaling stop copies of the web process again",
    });
    expect(texts(most)).toContain("this says nothing about the load now");
  });

  it("says when a worker's autoscaling stayed at its most, not for a copy that is silent", () => {
    const jobs = {
      worker: "jobs",
      activeCopies: ["app", "web2"],
      lastScaleAt: afterAt(-3),
    };
    expect(ids(found(reading({ workers: [jobs] })))).toEqual([
      "size.app.worker-jobs-autoscale-at-most",
    ]);
    expect(found(reading({ workers: [{ ...jobs, silent: "web2" }] }))).toEqual([]);
  });

  it("says when autoscaling never scaled in a week", () => {
    const idle = { activeCopies: [], workers: [{ worker: "jobs", activeCopies: ["app"] }] };
    const proposals = found(reading(idle, { installedAt: afterAt(-9) }));
    expect(ids(proposals)).toEqual([
      "size.app.autoscale-never-scaled",
      "size.app.worker-jobs-autoscale-never-scaled",
    ]);
    expect(texts(proposals[0])).toContain("[9 days]");
    expect(texts(proposals[0])).toContain(
      "You pay for the 2 servers kept for copies that never ran",
    );
    expect(found(reading(idle, { installedAt: afterAt(-6) }))).toEqual([]);
    // Unknown since when: nothing is said.
    expect(found(reading(idle))).toEqual([]);
  });

  it("proposes nothing on the counts of an autoscaler that is disarmed or paused", () => {
    const active = { activeCopies: ["web2", "web3"], lastScaleAt: afterAt(-2) };
    expect(found(reading({ ...active, state: "disarmed" }))).toEqual([]);
    expect(found(reading({ ...active, state: "paused" }))).toEqual([]);
  });

  it("says when autoscaling keeps refusing, with its reason", () => {
    const refusing = { since: afterAt(-3 / 24), reason: "Copy server web2 did not answer." };
    const [refused] = found(reading({}, { refusing }));
    expect(refused).toMatchObject({
      id: "reliability.app.autoscale-refusing",
      category: "reliability",
      urgency: "soon",
      apply: { kind: "command", command: "opscrew status" },
    });
    expect(texts(refused)).toContain("[for 3 hours or more]");
    expect(texts(refused)).toContain("It says: Copy server web2 did not answer");
    expect(found(reading({}, { refusing: { ...refusing, since: afterAt(-0.5 / 24) } }))).toEqual(
      [],
    );
  });

  it("says when a canary has been left running", () => {
    const canary = { at: AT, percent: 10, startedAt: afterAt(-5) };
    const [left] = rules(readingsOf(scaledPlan(), { canary, flags: " --env staging" }));
    expect(left).toMatchObject({
      id: "reliability.app.canary-left-running",
      urgency: "soon",
      apply: {
        kind: "manual",
        text: expect.stringContaining("opscrew canary promote --env staging"),
      },
    });
    expect(texts(left)).toContain("10% of them the canary's [5 days]");
    expect(
      rules(readingsOf(scaledPlan(), { canary: { ...canary, startedAt: afterAt(-2) } })),
    ).toEqual([]);
  });
});
