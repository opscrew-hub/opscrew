import { describe, expect, it } from "vitest";
import { APP_HOST, DATA_HOST, splitWorld } from "../status/__fixtures__/split";
import { testPlan } from "../testing";
import { autoscalerOutput, type FakeAutoscaler } from "../testing/controllers";
import { serverChecks } from "./servers";

/** Each check as `id: status`. */
function statuses(checks: { id: string; status: string }[]): string[] {
  return checks.map((check) => `${check.id}: ${check.status}`);
}

describe("verify's checks of an app on two servers", () => {
  it("passes when every server answers, every link is up and every port is published", async () => {
    const w = await splitWorld();
    const checks = await serverChecks(w.deps, w.plan, {
      remote: w.remote,
      network: w.network,
      flag: "",
    });
    expect(statuses(checks)).toEqual([
      "server-app-reachable: pass",
      "server-data-reachable: pass",
      "server-data-db-published: pass",
      "link-app-data: pass",
      "link-data-app: pass",
    ]);
    expect(checks.find((c) => c.id === "link-app-data")?.message).toBe(
      "The private link from server app to server data is up (last handshake 5 seconds ago, round trip 0.8 ms).",
    );
  });

  it("names the server and the next step for each failure", async () => {
    const w = await splitWorld();
    const data = w.servers[DATA_HOST];
    if (data !== undefined) data.ports = "db|0.0.0.0:5432->5432/tcp\n";
    w.handshakes.app = { data: 400 };
    const checks = await serverChecks(w.deps, w.plan, {
      remote: w.remote,
      network: w.network,
      flag: " --env prod",
    });
    const published = checks.find((c) => c.id === "server-data-db-published");
    expect(published).toMatchObject({
      status: "fail",
      message: `PostgreSQL (db) on server data is not published on its private address ${w.prefix}.2:5432, so the app can't reach it.`,
      remediation:
        "Run `opscrew provision --env prod` to fix it, then `opscrew verify --env prod` again.",
    });
    const link = checks.find((c) => c.id === "link-app-data");
    expect(link).toMatchObject({
      status: "fail",
      message:
        "The private link from server app to server data is down (last handshake 6 minutes ago, round trip 0.8 ms).",
    });
    expect(link?.remediation).toContain("WireGuard's UDP port 51820");
  });

  it("fails a server it cannot reach once, without its links", async () => {
    const w = await splitWorld();
    w.offline.add(DATA_HOST);
    const checks = await serverChecks(w.deps, w.plan, {
      remote: w.remote,
      network: w.network,
      flag: "",
    });
    expect(statuses(checks)).toEqual([
      "server-app-reachable: pass",
      "server-data-reachable: fail",
      "link-app-data: pass",
    ]);
    expect(checks[1]?.message).toMatch(/^OpsCrew could not read server data over SSH\. /);
    expect(checks[1]?.remediation).toContain("Check that server data is on");
  });

  it("warns when a server's login cannot become root to read the network", async () => {
    const w = await splitWorld();
    const data = w.servers[DATA_HOST];
    if (data !== undefined) data.privilege = "none";
    const checks = await serverChecks(w.deps, w.plan, {
      remote: w.remote,
      network: w.network,
      flag: "",
    });
    expect(checks.find((c) => c.id === "link-data-app")).toMatchObject({
      status: "warn",
      message:
        "OpsCrew can't read the private network on server data without root (give its login passwordless sudo).",
    });
  });

  it("checks nothing for a plan without a private network", async () => {
    const w = await splitWorld();
    expect(await serverChecks(w.deps, testPlan({ deployed: true }), { flag: "" })).toEqual([]);
    expect(w.commands).toEqual([]);
  });

  it("verifies web copy and worker copy containers alongside app-proxy on copy servers (033)", async () => {
    const w = await splitWorld();
    const scaled = {
      ...w.plan,
      app: { ...w.plan.app, servers: ["data"] },
      processes: {
        workers: [
          {
            name: "jobs",
            command: "node worker.js",
            source: "procfile" as const,
            enabled: true,
            count: 1,
            single: false,
            stopGraceSeconds: 30,
            memoryMb: 256,
            servers: ["data"],
          },
        ],
        cron: [],
      },
    };
    const data = w.servers[DATA_HOST];
    if (data !== undefined) {
      data.ports = `db|${w.prefix}.2:5432->5432/tcp\napp-proxy|${w.prefix}.2:18090->80/tcp\napp|\njobs|\n`;
    }
    const passing = await serverChecks(w.deps, scaled, {
      remote: w.remote,
      network: w.network,
      flag: "",
    });
    expect(statuses(passing)).toContain("server-data-app-proxy-published: pass");
    expect(statuses(passing)).toContain("server-data-web-copy: pass");
    expect(statuses(passing)).toContain("server-data-worker-jobs: pass");

    if (data !== undefined) {
      data.ports = `db|${w.prefix}.2:5432->5432/tcp\napp-proxy|${w.prefix}.2:18090->80/tcp\n`;
    }
    const failing = await serverChecks(w.deps, scaled, {
      remote: w.remote,
      network: w.network,
      flag: " --env prod",
    });
    expect(failing.find((c) => c.id === "server-data-web-copy")).toMatchObject({
      status: "fail",
      message: expect.stringContaining("web copy (app) is not running on server data"),
    });
    expect(failing.find((c) => c.id === "server-data-worker-jobs")).toMatchObject({
      status: "fail",
      message: expect.stringContaining("Worker copy jobs (jobs) is not running on server data"),
    });
  });
});

const DIGEST = (letter: string) => `ghcr.io/example/shop@sha256:${letter.repeat(64)}`;

/** The split app with a web copy and a copy of worker `jobs` on `data`, both scaled (100). */
async function scaledWorld(o: {
  /** The running services on `data` beside its database and proxy. */
  running?: string[];
  /** What the autoscaler's files say; `error`: the command fails; absent: no state there. */
  autoscaler?: FakeAutoscaler | "error";
  /** The release each server's `.env` names. */
  releases?: { app?: string; data?: string };
  minCopies?: number;
}) {
  const w = await splitWorld();
  const policy = (extra: object) => ({
    poolMode: "kept",
    cooldownSeconds: 300,
    monthlyBudgetCap: { amount: 50, currency: "EUR" },
    ...extra,
  });
  const plan = {
    ...w.plan,
    app: { ...w.plan.app, servers: ["data"] },
    processes: {
      workers: [
        {
          name: "jobs",
          command: "node worker.js",
          source: "procfile" as const,
          enabled: true,
          count: 1,
          single: false,
          stopGraceSeconds: 30,
          memoryMb: 256,
          servers: ["data"],
        },
      ],
      cron: [],
    },
    scaling: {
      autoscale: policy({ statelessCopies: ["data"], minCopies: o.minCopies ?? 1, maxCopies: 2 }),
      workerAutoscale: policy({
        workers: [{ worker: "jobs", copies: ["data"], minCopies: 1, maxCopies: 2 }],
      }),
    },
  } as unknown as typeof w.plan;
  const app = w.servers[APP_HOST];
  const data = w.servers[DATA_HOST];
  if (app === undefined || data === undefined) throw new Error("no servers");
  data.ports = [
    `db|${w.prefix}.2:5432->5432/tcp`,
    `app-proxy|${w.prefix}.2:18090->80/tcp`,
    ...(o.running ?? []).map((service) => `${service}|`),
    "",
  ].join("\n");
  const answers =
    (release: string | undefined, autoscaler?: FakeAutoscaler | "error") => (command: string) => {
      const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
      if (command.includes("==opscrew-controllers:")) {
        if (autoscaler === "error") return { exitCode: 1, stdout: "", stderr: "" };
        return ok(
          autoscaler === undefined
            ? "==opscrew-controllers:absent\n"
            : autoscalerOutput(autoscaler),
        );
      }
      return command.includes("APP_IMAGE=")
        ? ok(release === undefined ? "" : `${release}\n`)
        : undefined;
    };
  const releases = { app: DIGEST("a"), data: DIGEST("a"), ...o.releases };
  app.other = answers(releases.app, o.autoscaler);
  data.other = answers(releases.data);
  const checks = await serverChecks(w.deps, plan, {
    remote: w.remote,
    network: w.network,
    flag: "",
  });
  return { ...w, checks, check: (id: string) => checks.find((c) => c.id === id) };
}

const jobs = (activeCopies: string[], extra: object = {}) => [
  { worker: "jobs", activeCopies, ...extra },
];

describe("verify's checks of copies autoscaling starts and stops (100)", () => {
  it("passes copies the autoscaler keeps stopped, and says why they don't run", async () => {
    const w = await scaledWorld({ autoscaler: { active: [], workers: jobs(["app"]) } });
    expect(w.check("server-data-web-copy")).toMatchObject({
      status: "pass",
      message:
        "The web copy (app) is stopped on server data because autoscaling doesn't need it now. `opscrew status` shows the copies that run.",
    });
    expect(w.check("server-data-worker-jobs")).toMatchObject({
      status: "pass",
      message: expect.stringContaining("because autoscaling doesn't need it now"),
    });
  });

  it("fails copies the autoscaler wants to run", async () => {
    const w = await scaledWorld({
      autoscaler: { active: ["data"], workers: jobs(["app", "data"]) },
    });
    expect(w.check("server-data-web-copy")).toMatchObject({
      status: "fail",
      message:
        "The web copy (app) is not running on server data, although autoscaling wants it to run, so the load balancer cannot route traffic there.",
    });
    expect(w.check("server-data-worker-jobs")?.status).toBe("fail");
  });

  it("fails a stopped copy that the least number of copies needs", async () => {
    const w = await scaledWorld({
      minCopies: 2,
      autoscaler: { active: [], workers: jobs([]) },
    });
    expect(w.check("server-data-web-copy")?.status).toBe("fail");
    // Worker jobs keeps one copy, and app comes first.
    expect(w.check("server-data-worker-jobs")?.status).toBe("pass");
  });

  it("passes a worker's copy that finishes its last job", async () => {
    const w = await scaledWorld({
      autoscaler: { active: [], workers: jobs(["app", "data"], { draining: "data" }) },
    });
    expect(w.check("server-data-worker-jobs")?.status).toBe("pass");
  });

  it("says it can't tell when the autoscaler's state can't be read", async () => {
    for (const autoscaler of ["error", undefined, {}] as const) {
      const w = await scaledWorld(autoscaler === undefined ? {} : { autoscaler });
      for (const id of ["server-data-web-copy", "server-data-worker-jobs"]) {
        expect(w.check(id)).toMatchObject({
          status: "warn",
          message: expect.stringContaining("but OpsCrew could not tell"),
        });
      }
    }
  });

  it("names a copy on another release than app, and one it can't compare", async () => {
    const same = await scaledWorld({ running: ["app", "jobs"], autoscaler: { active: ["data"] } });
    expect(same.check("server-data-release")).toMatchObject({ status: "pass" });
    expect(same.check("server-data-web-copy")).toMatchObject({ status: "pass" });

    const other = await scaledWorld({ releases: { data: DIGEST("b") } });
    expect(other.check("server-data-release")).toMatchObject({
      status: "warn",
      message:
        "Server data has release sha256:bbbbbbbbbbbb of the app, and server app has sha256:aaaaaaaaaaaa.",
      remediation: expect.stringContaining("Run the latest run of the deploy workflow again"),
    });

    const unread = await scaledWorld({ releases: { data: "shop:latest" } });
    expect(unread.check("server-data-release")).toMatchObject({
      status: "warn",
      message: expect.stringContaining("could not read which release of the app server data has"),
    });
  });
});
