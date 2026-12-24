import { describe, expect, it } from "vitest";
import { APP_HOST, DATA_HOST, splitWorld } from "../status/__fixtures__/split";
import { testPlan } from "../testing";
import { autoscalerOutput, type FakeAutoscaler } from "../testing/controllers";
import { withCreatedCopies } from "../testing/on-demand";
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

  it("says that it doesn't check the servers on demand (100, T10021)", async () => {
    const w = await splitWorld();
    const options = { remote: w.remote, network: w.network, flag: "" };
    const checks = await serverChecks(w.deps, withCreatedCopies(w.plan), options);
    expect(checks.find((check) => check.id === "servers-on-demand")).toMatchObject({
      status: "skip",
      message: expect.stringContaining("web-9 and job-9"),
    });
    const others = await serverChecks(w.deps, w.plan, options);
    expect(others.map((check) => check.id)).not.toContain("servers-on-demand");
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
  /** The running services on `app`: its web process and worker, unless said. */
  appRunning?: string[];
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
  app.ports = (o.appRunning ?? ["app", "jobs"]).map((service) => `${service}|\n`).join("");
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
    for (const autoscaler of ["error", {}] as const) {
      const w = await scaledWorld({ autoscaler });
      for (const id of ["server-data-web-copy", "server-data-worker-jobs"]) {
        expect(w.check(id)).toMatchObject({
          status: "warn",
          message: expect.stringContaining("but OpsCrew could not tell"),
        });
      }
    }
  });

  it("fails a copy that doesn't run while no recipe is installed: every copy must run then", async () => {
    // Never approved, and removed after it left its state.
    const removed = { installed: false, active: [], workers: jobs(["app"]) } as const;
    for (const autoscaler of [undefined, removed] as const) {
      const w = await scaledWorld(
        autoscaler === undefined
          ? {}
          : { autoscaler: { ...autoscaler, active: [...autoscaler.active] } },
      );
      for (const id of ["server-data-web-copy", "server-data-worker-jobs"]) {
        expect(w.check(id)).toMatchObject({
          status: "fail",
          message: expect.stringContaining(
            "Autoscaling isn't installed on server app, so every copy must run",
          ),
          remediation: expect.stringContaining("opscrew provision"),
        });
      }
    }
  });

  it("never passes a copy autoscaling tried to start and couldn't: it quotes the open alert", async () => {
    const alert = (worker: string | undefined, reason: string) => ({
      time: "2026-10-28T10:00:00Z",
      action: "refused-state",
      reason,
      alertOwner: true,
      ...(worker === undefined ? {} : { worker }),
    });
    const REASON = "Copy data did not pass health check after start.";
    const web = await scaledWorld({
      autoscaler: { active: [], workers: jobs(["app"]), actions: [alert(undefined, REASON)] },
    });
    expect(web.check("server-data-web-copy")).toMatchObject({
      status: "warn",
      message: expect.stringContaining(REASON),
    });
    const CRASHED = 'Worker "jobs" on data stopped right after its start.';
    const worker = await scaledWorld({
      autoscaler: { active: [], workers: jobs(["app"]), actions: [alert("jobs", CRASHED)] },
    });
    expect(worker.check("server-data-worker-jobs")).toMatchObject({
      status: "warn",
      message: expect.stringContaining(CRASHED),
    });
    // Also for a copy it wants to run, while enough others do.
    const wanted = await scaledWorld({
      autoscaler: {
        active: ["data"],
        workers: jobs(["app", "data"]),
        actions: [alert(undefined, REASON)],
      },
      appRunning: ["app", "jobs"],
    });
    expect(wanted.check("server-data-web-copy")?.status).toBe("warn");
  });

  it("fails with an open alert when fewer copies run than the recipe's least", async () => {
    const actions = [
      {
        time: "2026-10-28T10:00:00Z",
        action: "refused-state",
        reason: "Starting copy data failed.",
        alertOwner: true,
      },
    ];
    const w = await scaledWorld({
      minCopies: 2,
      autoscaler: { active: [], workers: jobs(["app"]), actions },
      appRunning: ["app", "jobs"],
    });
    expect(w.check("server-data-web-copy")).toMatchObject({
      status: "fail",
      message: expect.stringContaining("Starting copy data failed."),
    });
    expect(w.check("server-data-worker-jobs")?.status).toBe("warn");
  });

  it("fails when too few copies run, whatever its state says of the one that doesn't", async () => {
    // Its timer is dead: nothing refuses, and the copy on app went as well.
    const states: FakeAutoscaler[] = [
      { active: [], workers: jobs(["app"]) },
      { active: [], workers: jobs([]) },
      {},
    ];
    for (const autoscaler of states) {
      const w = await scaledWorld({ autoscaler, appRunning: ["app"] });
      expect(w.check("server-data-worker-jobs")).toMatchObject({
        status: "fail",
        message: expect.stringContaining("Fewer copies run than the 1 the recipe keeps at least."),
      });
      expect(w.check("server-app-worker-jobs")).toMatchObject({
        status: "fail",
        message: expect.stringContaining("is not running on server app"),
      });
      // The web process has enough copies.
      expect(w.check("server-data-web-copy")?.status).not.toBe("fail");
    }
    const web = await scaledWorld({
      autoscaler: { active: [], workers: jobs(["app"]) },
      appRunning: ["jobs"],
    });
    expect(web.check("server-data-web-copy")?.status).toBe("fail");
    expect(web.check("server-app-worker-jobs")?.status).toBe("pass");
  });

  it("fails a scaled worker's copy on app that is down while another one runs", async () => {
    const w = await scaledWorld({
      autoscaler: { active: ["data"], workers: jobs(["app", "data"]) },
      appRunning: ["app"],
      running: ["app", "jobs"],
    });
    expect(w.check("server-data-worker-jobs")?.status).toBe("pass");
    expect(w.check("server-app-worker-jobs")?.status).toBe("fail");
  });

  it("only warns for an app stopped on purpose or held, whatever autoscaling wrote", async () => {
    const line = { time: "2026-10-28T10:00:00Z", worker: "jobs" };
    const alert = {
      ...line,
      action: "refused-state",
      reason: 'Worker "jobs" did not start.',
      alertOwner: true,
    };
    const states: FakeAutoscaler[] = [
      { active: [], workers: jobs(["app"]) },
      { active: [], workers: jobs(["app"]), actions: [alert] },
      // The last line says that the copy was started, and nothing says that it was stopped.
      {
        active: [],
        workers: jobs(["app"]),
        actions: [{ ...line, action: "scale-out", copies: ["app", "data"] }],
      },
      // As `opscrew stop` leaves it: the controller changes nothing while the app is stopped.
      { active: ["data"], workers: jobs(["app", "data"]) },
    ];
    for (const autoscaler of states) {
      const w = await scaledWorld({ autoscaler: { ...autoscaler, held: true }, appRunning: [] });
      for (const id of ["server-data-web-copy", "server-data-worker-jobs"]) {
        expect(w.check(id)).toMatchObject({
          status: "warn",
          message: expect.stringContaining("its copies wait with it"),
        });
      }
      expect(w.check("server-app-worker-jobs")).toBeUndefined();
    }
  });

  it("ignores the refusal of a worker the plan no longer scales", async () => {
    const refused = (worker: string) => ({
      time: "2026-10-28T10:00:00Z",
      action: "refused-state",
      reason: `Worker "${worker}" did not start.`,
      alertOwner: true,
      worker,
    });
    const old = await scaledWorld({
      autoscaler: { active: [], workers: jobs(["app"]), actions: [refused("mail")] },
    });
    expect(old.check("server-data-worker-jobs")?.status).toBe("pass");
    expect(old.check("server-data-web-copy")?.status).toBe("pass");
    // One that stands under it still counts.
    const both = await scaledWorld({
      autoscaler: {
        active: [],
        workers: jobs(["app"]),
        actions: [refused("jobs"), refused("mail")],
      },
    });
    expect(both.check("server-data-worker-jobs")).toMatchObject({
      status: "warn",
      message: expect.stringContaining('Worker "jobs" did not start.'),
    });
  });

  it("warns of a worker's copy that stopped by itself, with no alert", async () => {
    const started = {
      time: "2026-10-28T10:00:00Z",
      action: "scale-out",
      copies: ["app", "data"],
      worker: "jobs",
    };
    const gone = await scaledWorld({
      autoscaler: { active: [], workers: jobs(["app"]), actions: [started] },
    });
    expect(gone.check("server-data-worker-jobs")).toMatchObject({
      status: "warn",
      message: expect.stringContaining("autoscaling started it and never stopped it"),
    });
    const stopped = { ...started, action: "scale-in", copies: ["app"] };
    const asked = await scaledWorld({
      autoscaler: { active: [], workers: jobs(["app"]), actions: [started, stopped] },
    });
    expect(asked.check("server-data-worker-jobs")?.status).toBe("pass");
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
