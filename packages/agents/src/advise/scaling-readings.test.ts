/**
 * Advise's reads of the autoscaler and the canary on the app's server (100, T10010): only for a
 * plan that has them, audited, and what can't be read said, never guessed.
 */
import { IMAGES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { updateServerAddresses } from "../shared";
import type { ControllerActionEntry } from "../status/controllers";
import { figuresOutput, ownPlan, testPlan } from "../testing";
import { autoscalerOutput, type FakeAutoscaler } from "../testing/controllers";
import { deployed, IPS, NOW, scenario } from "./__fixtures__/environment";
import { readAdvice, refusingSince } from "./readings";
import { renderAdviceReport } from "./render";
import { runAdvise } from "./run";

const base = deployed(testPlan());

/** The example with its web process autoscaled on `web2`, and a canary. */
const scaled = {
  ...base,
  scaling: {
    canary: { enabled: true },
    autoscale: {
      poolMode: "kept",
      statelessCopies: ["web2"],
      minCopies: 1,
      maxCopies: 2,
      cooldownSeconds: 300,
      triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 30 }],
      monthlyBudgetCap: { amount: 50, currency: "EUR" },
      allowScaleInRemoval: true,
    },
  },
} as unknown as DeployPlan;

/** `minutes` before the reading, as the action log has it. */
const ago = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString().replace(/\.\d+Z$/, "Z");

const CANARY = "---OPSCREW_CANARY---";
const RELEASE = "---OPSCREW_RELEASE---";
const PROXY = "---OPSCREW_PROXY_JSON---";

function canaryOutput(line: string, enabled = true): string {
  const rollout = { enabled, percentage: enabled ? 10 : 0 };
  return `${CANARY}\n${line}\n${RELEASE}\n\n\n${PROXY}\n${JSON.stringify({ shop: { rollout } })}\n`;
}

/** The scenario whose app's server has `autoscaler` (none: no state) and answers the canary read. */
async function world(o: { plan?: DeployPlan; autoscaler?: FakeAutoscaler; canary?: string }) {
  const w = await scenario({
    plan: base,
    host: {
      figures: figuresOutput("shop"),
      other: (command, input) => {
        if (command.includes("==opscrew-controllers:")) {
          return o.autoscaler === undefined
            ? "==opscrew-controllers:absent\n"
            : autoscalerOutput(o.autoscaler);
        }
        return `${command}${input ?? ""}`.includes(CANARY) ? o.canary : undefined;
      },
    },
  });
  return { ...w, plan: o.plan ?? scaled };
}

const entry = (minutes: number, action = "refused-state", reason = "no answer") =>
  ({ time: ago(minutes), action, reason }) as ControllerActionEntry;

describe("refusingSince", () => {
  it("is the first of the refusals at the log's end", () => {
    expect(
      refusingSince([entry(90, "scale-out"), entry(70), entry(60), entry(50), entry(40)], NOW),
    ).toBeUndefined();
    const refusals = [80, 70, 60, 50, 40, 30, 20, 10, 1].map((m) => entry(m));
    expect(refusingSince([entry(90, "scale-out"), ...refusals], NOW)).toEqual({
      since: ago(80),
      reason: "no answer",
    });
    // A gap starts it again, and an action after them ends it.
    expect(refusingSince([entry(80), entry(10), entry(1)], NOW)?.since).toBe(ago(10));
    expect(refusingSince([...refusals, entry(0, "scale-out")], NOW)).toBeUndefined();
    expect(refusingSince([], NOW)).toBeUndefined();
  });

  it("counts a worker's refusal, logged once, from its own line while it is the open alert", () => {
    const of = (worker: string, ...given: Parameters<typeof entry>) => ({
      ...entry(...given),
      holder: `run-1:${worker}`,
    });
    const FAILED = 'Worker "jobs" on web2 stopped right after its start.';
    const refused = of("jobs", 180, "refused-state", FAILED);
    expect(refusingSince([of("jobs", 600, "scale-out"), refused], NOW)).toEqual({
      since: ago(180),
      reason: FAILED,
      worker: "jobs",
    });
    // Said again after another worker's line: still the first one's time and reason.
    const again = of(
      "jobs",
      5,
      "refused-state",
      'Worker "jobs" is still held back, as said before.',
    );
    expect(refusingSince([refused, of("mail", 6, "scale-out"), again], NOW)).toEqual({
      since: ago(180),
      reason: FAILED,
      worker: "jobs",
    });
    // Over once it can be scaled again, or did.
    expect(refusingSince([refused, of("jobs", 1, "resumed")], NOW)).toBeUndefined();
    expect(refusingSince([refused, of("jobs", 9, "resumed"), of("jobs", 2)], NOW)?.since).toBe(
      ago(2),
    );
  });
});

describe("a refusal of a worker the plan no longer scales", () => {
  it("is none of advise's: it would never end", async () => {
    const w = await world({
      autoscaler: {
        active: ["web2"],
        installedAt: ago(20_000),
        actions: [{ time: ago(600), action: "refused-state", reason: "gone", worker: "mail" }],
      },
    });
    const { readings } = await readAdvice(w.deps, w.plan, "", w.options);
    expect(readings.autoscaler).toBeDefined();
    expect(readings.autoscaler).not.toHaveProperty("refusing");
    expect(readings.autoscaler?.controller).not.toHaveProperty("openAlert");
  });
});

describe("advise's reads of autoscaling and the canary", () => {
  it("reads neither for a plan without them", async () => {
    const w = await world({ plan: base });
    const { readings } = await readAdvice(w.deps, w.plan, "", w.options);
    expect(readings).not.toHaveProperty("autoscaler");
    expect(readings).not.toHaveProperty("canary");
    expect(readings).not.toHaveProperty("onDemand");
    expect(
      w.servers.commands.filter(
        (c) => c.command.includes("opscrew-controllers") || c.command.includes(CANARY),
      ),
    ).toEqual([]);
  });

  it("reads your own server's canary in the root image, as `canary status` does (#784)", async () => {
    const own = ownPlan({ deployed: true });
    const plan: DeployPlan = {
      ...own,
      target: { ...own.target, edge: "caddy" } as DeployPlan["target"],
      scaling: { canary: { enabled: true } },
    };
    const commands: string[] = [];
    const w = await scenario({
      plan,
      host: {
        figures: figuresOutput("shop"),
        other: (command, input) => {
          commands.push(command);
          if (command.includes("# opscrew-host: privilege")) return "docker\n";
          return `${command}${input ?? ""}`.includes(CANARY)
            ? canaryOutput(`true|image|0|/shop-canary-1|${ago(6000)}`)
            : undefined;
        },
      },
    });
    await updateServerAddresses(w.deps.paths, (current) => ({
      ...current,
      own: { host: IPS.app, port: 22, user: "ops", agent: true },
    }));
    const { readings } = await readAdvice(w.deps, plan, "", w.options);
    expect(readings.canary?.percent).toBe(10);
    expect(commands.some((command) => command.includes(IMAGES.caddy.ref))).toBe(true);
  });

  it("gives the autoscaler's state, the time of its recipe, its refusals and the canary", async () => {
    const w = await world({
      autoscaler: {
        active: ["web2"],
        lastScaleAt: ago(3000),
        installedAt: ago(20_000),
        actions: [70, 60, 50, 40, 30, 20, 10, 1].map((m) => ({
          time: ago(m),
          action: "refused-state",
          reason: "Copy server web2 did not answer status check.",
        })),
      },
      canary: canaryOutput(`true|image|0|/shop-canary-1|${ago(6000)}`),
    });
    const { readings, checked } = await readAdvice(w.deps, w.plan, "", w.options);
    expect(readings.autoscaler).toMatchObject({
      at: NOW.toISOString(),
      controller: { activeCopies: ["web2"], lastScaleAt: new Date(ago(3000)).toISOString() },
      installedAt: new Date(ago(20_000)).toISOString(),
      refusing: { since: ago(70), reason: "Copy server web2 did not answer status check." },
    });
    expect(readings.canary).toEqual({
      at: NOW.toISOString(),
      percent: 10,
      startedAt: new Date(ago(6000)).toISOString(),
    });
    expect(checked).toEqual(
      expect.arrayContaining(["the autoscaler's state", "the canary release"]),
    );
    for (const action of ["read the autoscaler's state", "read the canary release"]) {
      expect(w.deps.audit.entries).toContainEqual(
        expect.objectContaining({
          kind: "remote-exec",
          action: `${action} (read-only)`,
          target: "server app",
        }),
      );
    }
    const report = await runAdvise(w.deps, w.plan, w.options);
    expect(report.proposals.map((p) => p.id)).toEqual(
      expect.arrayContaining([
        "size.app.autoscale-at-most",
        "reliability.app.autoscale-refusing",
        "reliability.app.canary-left-running",
      ]),
    );
    expect(report).not.toHaveProperty("onDemand");
  });

  it("reads that the canary keeps restarting (#611, finding 15)", async () => {
    for (const running of ["true", "false"]) {
      const w = await world({
        autoscaler: { active: [] },
        canary: canaryOutput(`${running}|image|7|/shop-canary-1|${ago(6000)}|true|${ago(0)}|`),
      });
      const { readings } = await readAdvice(w.deps, w.plan, "", w.options);
      expect(readings.canary?.trouble).toContain("is restarting (7 restarts)");
    }
  });

  it("says what it could not read, and proposes nothing on it", async () => {
    const none = await world({ canary: canaryOutput("true|image|0|/shop-canary-1") });
    const report = await runAdvise(none.deps, none.plan, none.options);
    expect(report.notRead).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^the autoscaler's state: it has left none on the server yet/),
        "the canary release: the server didn't say since when it runs",
      ]),
    );
    expect(report.proposals.filter((p) => /autoscale|canary/.test(p.id))).toEqual([]);

    const down = await world({ autoscaler: {} });
    expect((await runAdvise(down.deps, down.plan, down.options)).notRead).toContainEqual(
      expect.stringMatching(/^the canary release: OpsCrew could not reach it/),
    );
  });

  it("proposes nothing while no canary runs", async () => {
    const w = await world({ autoscaler: { active: [] }, canary: canaryOutput("false||0|", false) });
    const { readings } = await readAdvice(w.deps, w.plan, "", w.options);
    expect(readings).not.toHaveProperty("canary");
  });

  it("says how many servers on demand run and what they cost", async () => {
    const w = await world({
      autoscaler: {
        active: ["pool-1", "pool-2"],
        recipe: {
          policy: { poolMode: "on-demand" },
          pricing: {
            provider: "hetzner",
            serverType: "cx23",
            unitMonthlyCost: 5.99,
            currency: "EUR",
          },
          pricingAsOf: "2026-11-01",
        },
      },
    });
    const report = await runAdvise(w.deps, w.plan, w.options);
    expect(report.onDemand).toEqual({
      servers: ["pool-1", "pool-2"],
      provider: "hetzner",
      serverType: "cx23",
      monthlyEach: { amount: 5.99, currency: "EUR" },
      asOf: "2026-11-01",
    });
    expect(renderAdviceReport(report, "")).toContain(
      "Servers on demand: 2 servers run now (pool-1 and pool-2), each billed for the hours it runs: €5.99 for a whole month, €11.98 for all of them (cx23, prices of 2026-11-01). `opscrew secure` and the scheduled disk check don't look at them",
    );
  });
});
