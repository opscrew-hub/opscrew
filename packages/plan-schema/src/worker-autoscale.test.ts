// Feature 100 (T10004): `scaling.workerAutoscale`, plan decisions 1 and 3.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  type ControllerInstallFacts,
  controllerInstallIssues,
  type DeployPlan,
  DeployPlanSchema,
  parseArtifact,
  type ScaledWorker,
  type WorkerAutoscalePolicy,
  type WorkerAutoscalePolicyInput,
  workerAutoscaleIssues,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const key = () => randomBytes(32).toString("base64");

function server(name: string) {
  return {
    name,
    target: {
      provider: "hetzner" as const,
      mode: "vps-compose" as const,
      location: "nbg1",
      serverType: "cpx22",
      backups: false,
    },
  };
}

const backlog = {
  command: "node backlog.js mailer",
  unit: "jobs" as const,
  scaleOutAbove: 100,
  scaleInBelow: 5,
};

function entry(over: Record<string, unknown> = {}) {
  return {
    worker: "mailer",
    copies: ["w-2", "w-3"],
    maxCopies: 3,
    backlog,
    monthlyShare: { amount: 20, currency: "EUR" },
    ...over,
  };
}

const CAP = { amount: 60, currency: "EUR" as const };

/** A plan with worker `mailer` on app, w-2 and w-3, and worker `reports` on app and w-4. */
async function plan(
  scaling: Record<string, unknown> | undefined,
  over: (draft: Record<string, unknown>) => Record<string, unknown> = (draft) => draft,
) {
  const base = parseArtifact(
    "plan",
    await readFile(new URL("plan.yaml", FIXTURES), "utf8"),
    "fixture",
  );
  const names = ["w-2", "w-3", "w-4", "web-2"];
  return over({
    ...base,
    app: { ...base.app, servers: ["web-2"] },
    processes: {
      workers: [
        {
          name: "mailer",
          command: "node mailer.js",
          source: "user",
          servers: ["w-2", "w-3"],
        },
        { name: "reports", command: "node reports.js", source: "user", servers: ["w-4"] },
        { name: "beat", command: "node beat.js", source: "user", single: true },
      ],
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "node nightly.js" }],
    },
    servers: names.map(server),
    network: {
      range: "10.200.4.0/24",
      members: ["app", ...names].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: key(),
      })),
    },
    ...(scaling === undefined ? {} : { scaling }),
  });
}

async function issues(
  workers: unknown[],
  rest: Record<string, unknown> = {},
  scaling: Record<string, unknown> = {},
  over?: (draft: Record<string, unknown>) => Record<string, unknown>,
): Promise<string[]> {
  const parsed = DeployPlanSchema.safeParse(
    await plan({ workerAutoscale: { monthlyBudgetCap: CAP, workers, ...rest }, ...scaling }, over),
  );
  return parsed.success
    ? []
    : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

describe("scaling.workerAutoscale (feature 100)", () => {
  it("takes a worker with its bounds and fills the defaults", async () => {
    const parsed = DeployPlanSchema.parse(
      await plan({ workerAutoscale: { monthlyBudgetCap: CAP, workers: [entry()] } }),
    );
    expect(parsed.scaling).toEqual({
      workerAutoscale: {
        poolMode: "kept",
        monthlyBudgetCap: CAP,
        workers: [
          {
            worker: "mailer",
            copies: ["w-2", "w-3"],
            minCopies: 1,
            maxCopies: 3,
            cooldownSeconds: 300,
            backlog: { ...backlog, sustainedSeconds: 60, timeoutSeconds: 15 },
            monthlyShare: { amount: 20, currency: "EUR" },
            allowScaleInRemoval: false,
          },
        ],
      },
    });
  });

  it("takes minCopies 0 when written out, and shares that add up to more than the cap", async () => {
    expect(
      await issues([
        entry({ minCopies: 0, monthlyShare: { amount: 50, currency: "EUR" } }),
        entry({
          worker: "reports",
          copies: ["w-4"],
          maxCopies: 2,
          monthlyShare: { amount: 50, currency: "EUR" },
        }),
      ]),
    ).toEqual([]);
  });

  it.each([
    ["an unknown worker", entry({ worker: "mailers" }), /names no worker.*use one of mailer/],
    ["a single worker", entry({ worker: "beat" }), /it is single.*exactly once/],
    ["a cron job", entry({ worker: "nightly" }), /can't be cron/],
    ["the release command", entry({ worker: "release" }), /release command runs once per deploy/],
    ["app among the copies", entry({ copies: ["app", "w-2"] }), /always holds the first copy/],
    ["a server twice", entry({ copies: ["w-2", "w-2"] }), /must not name a server twice/],
    [
      "a server the worker isn't on",
      entry({ copies: ["w-2", "w-4"] }),
      /"w-4" is not in the servers/,
    ],
    ["a left out server", entry({ copies: ["w-2"], maxCopies: 2 }), /must name "w-3" too/],
    ["counts that don't match", entry({ maxCopies: 2 }), /1 \+ the number of copies/],
    ["min not below max", entry({ minCopies: 3 }), /must be greater than minCopies/],
    ["a share in another currency", entry({ monthlyShare: { amount: 1, currency: "USD" } }), /EUR/],
    ["a scale-in at 0", entry({ backlog: { ...backlog, scaleInBelow: 0 } }), /use 1 to scale in/],
    [
      "a threshold the controller's shell can't read",
      entry({ backlog: { ...backlog, scaleInBelow: 1e-7 } }),
      /scaleInBelow: must be at least 0\.000001/,
    ],
    ["crossed thresholds", entry({ backlog: { ...backlog, scaleInBelow: 100 } }), /lower than/],
    ["a slow command", entry({ backlog: { ...backlog, timeoutSeconds: 31 } }), /timeoutSeconds/],
    ["two lines", entry({ backlog: { ...backlog, command: "a\nb" } }), /single line/],
  ])("refuses %s and says what to change", async (_name, worker, message) => {
    expect((await issues([worker])).join("\n")).toMatch(message);
  });

  it("refuses a worker that is turned off", async () => {
    const found = await issues([entry()], {}, {}, (draft) => {
      const { workers, cron } = draft.processes as { workers: object[]; cron: unknown[] };
      return {
        ...draft,
        processes: { workers: [{ ...workers[0], enabled: false }, ...workers.slice(1)], cron },
      };
    });
    expect(found.join("\n")).toMatch(/turned off/);
  });

  it("refuses servers on demand until the controller can create them", async () => {
    expect((await issues([entry()], { poolMode: "on-demand" })).join("\n")).toMatch(
      /workerAutoscale\.poolMode: can't be "on-demand" for workers yet: use "kept"/,
    );
  });

  it("takes created servers for a worker that has none of its own, once they are built", async () => {
    const check = async (over: Partial<WorkerAutoscalePolicy>, servers?: string[]) => {
      const { scaling, ...rest } = DeployPlanSchema.parse(
        await plan({ workerAutoscale: { monthlyBudgetCap: CAP, workers: [entry()] } }),
      );
      const policy = { ...(scaling?.workerAutoscale as WorkerAutoscalePolicy), ...over };
      const processes = {
        ...rest.processes,
        workers: rest.processes.workers.map((worker) => ({ ...worker, servers })),
      };
      return workerAutoscaleIssues(policy, { ...rest, processes }).map((i) => i.message);
    };
    const mailer = DeployPlanSchema.parse(
      await plan({ workerAutoscale: { monthlyBudgetCap: CAP, workers: [entry()] } }),
    ).scaling?.workerAutoscale?.workers[0] as ScaledWorker;
    const onDemand = (...copies: string[]) => ({
      poolMode: "on-demand" as const,
      workers: [{ ...mailer, copies }],
    });
    expect(await check(onDemand("job-2", "job-3"))).toEqual([]);
    expect(await check(onDemand("w-2", "job-3"))).toEqual([
      expect.stringMatching(/"w-2" is already in servers: the pool creates and deletes its own/),
    ]);
    expect(await check(onDemand("job-2", "job-3"), ["w-2"])).toEqual([
      expect.stringMatching(/also runs on w-2, outside the approved counts/),
    ]);
  });

  it("refuses the same worker or the same server twice", async () => {
    expect((await issues([entry(), entry()])).join("\n")).toMatch(/must not name a worker twice/);
    expect(
      (await issues([entry(), entry({ worker: "reports", copies: ["w-3", "w-4"] })])).join("\n"),
    ).toMatch(/"w-3" already holds the copies of worker "mailer"/);
  });

  it("refuses a server that also holds data", async () => {
    const found = await issues([entry()], {}, {}, (draft) => ({
      ...draft,
      services: (draft.services as object[]).map((service) => ({ ...service, server: "w-2" })),
    }));
    expect(found.join("\n")).toMatch(/"w-2" holds data \(/);
  });

  describe("with scaling.autoscale", () => {
    const web = {
      app: "acme-shop",
      environment: "prod",
      billing: "kept",
      statelessCopies: ["web-2"],
      minCopies: 1,
      maxCopies: 2,
      triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 25 }],
      monthlyBudgetCap: CAP,
    };
    const withWeb = async (
      policy: Record<string, unknown>,
      over?: (draft: Record<string, unknown>) => Record<string, unknown>,
    ) => {
      const base = (await plan(undefined)) as unknown as DeployPlan;
      return issues([entry()], {}, { autoscale: { ...web, app: base.app.name, ...policy } }, over);
    };

    it("takes both with one cap", async () => {
      expect(await withWeb({})).toEqual([]);
    });

    it("refuses two caps", async () => {
      expect((await withWeb({ monthlyBudgetCap: { ...CAP, amount: 61 } })).join("\n")).toMatch(
        /must equal scaling\.autoscale\.monthlyBudgetCap \(61 EUR\)/,
      );
    });

    it("refuses two pool modes", async () => {
      expect((await withWeb({ poolMode: "on-demand", billing: "per-copy" })).join("\n")).toMatch(
        /must equal scaling\.autoscale\.poolMode \("on-demand"\)/,
      );
    });

    it("refuses a server of the web pool", async () => {
      const found = await withWeb({ statelessCopies: ["web-2", "w-2"] }, (draft) => ({
        ...draft,
        app: { ...(draft.app as object), servers: ["web-2", "w-2"] },
      }));
      expect(found.join("\n")).toMatch(/a server serves one pool only/);
    });
  });
});

describe("controllerInstallIssues for workers (feature 100)", () => {
  const clean = {
    otherApps: [],
    sharedWithPreviews: false,
    otherAppRunner: false,
    copyKeyMisplaced: false,
    hasAlertPath: true,
  };
  const policy = { monthlyBudgetCap: CAP, workers: [entry()] } as WorkerAutoscalePolicyInput;
  const check = async (facts: Partial<ControllerInstallFacts>) =>
    controllerInstallIssues(DeployPlanSchema.parse(await plan({ workerAutoscale: policy })), {
      ...clean,
      workerAutoscale: policy,
      fullPoolMonthlyCost: { amount: 40, currency: "EUR" },
      workerMonthlyCosts: { mailer: 12 },
      ...facts,
    });

  it("allows an isolated pool that fits the cap and the share", async () => {
    expect(await check({})).toEqual([]);
  });

  it.each<[string, Partial<ControllerInstallFacts>, RegExp]>([
    ["another app", { otherApps: ["blog"] }, /shared with other app/],
    ["no alert path", { hasAlertPath: false }, /alert path/],
    ["a full cap", { fullPoolMonthlyCost: { amount: 61, currency: "EUR" } }, /exceeds monthly/],
    ["an unknown total", { fullPoolMonthlyCost: undefined }, /is required to verify/],
    ["a full share", { workerMonthlyCosts: { mailer: 21 } }, /more than its monthlyShare/],
    ["an unknown price", { workerMonthlyCosts: {} }, /is not known/],
  ])("refuses %s", async (_name, facts, message) => {
    expect((await check(facts)).join("\n")).toMatch(message);
  });
});
