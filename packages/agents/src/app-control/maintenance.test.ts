/**
 * `opscrew maintenance on` and `off` (feature 107) against fake servers: what is asked, in which order
 * the servers change, and that an app a step failed on stays closed until the same command finishes.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { CLOSED_PAGE_HTML } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type Retarget } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { localPlan } from "../localhost/__fixtures__/computer";
import { ensureDeployKey, type OwnServerConnectionInput, updateServerAddresses } from "../shared";
import { writePoolRecord } from "../shared/pool-record";
import {
  DATA_IPV4,
  fakeRuns,
  snapshotWorld,
  splitStagingPlan,
  stagingPlan,
} from "../snapshot/__fixtures__/world";
import { portainerPlan, SERVER_IPV4, targetOf, testPlan } from "../testing";
import { POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { type FakeServerState, makeFakeHostFactory, otherAppsStub } from "./__fixtures__/hosts";
import {
  isAppMaintenanceRequest,
  type MaintenanceOptions,
  type MaintenanceVerb,
  maintainApp,
  maintenanceRefusal,
} from "./maintenance";
import { maintenancePagePath } from "./maintenance-page";

const container = (service: string, at: number) => ({
  id: String(at).repeat(24),
  service,
  state: "running",
  startedAt: "2026-12-24T08:00:00Z",
  image: "sha256:111111111111",
});

/** `shop` in staging: web, cron and the worker `mailer` on `app`, and a second copy of web and `mailer` on `data`. */
function twoServers(): DeployPlan {
  const plan = splitStagingPlan();
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, servers: ["data"] },
    processes: {
      workers: [{ name: "mailer", command: "node mailer.js", source: "user", servers: ["data"] }],
      cron: [{ name: "night", schedule: "0 3 * * *", command: "node night.js" }],
    },
  });
}

/** {@link twoServers} behind the provider's load balancer. */
function balancedPlan(): DeployPlan {
  const plan = twoServers();
  return DeployPlanSchema.parse({
    ...plan,
    dns: {
      ...testPlan({ domain: "shop.example.com" }).dns,
      provider: "cloudflare",
      proxied: true,
    },
    security: { ...plan.security, httpAllowedFrom: "any" },
    scaling: { loadBalancer: { kind: "provider" } },
  });
}

async function world(
  o: {
    plan?: DeployPlan;
    app?: Partial<FakeServerState>;
    data?: Partial<FakeServerState>;
    approve?: boolean;
    /** What happens elsewhere while the approval waits. */
    meanwhile?: () => void;
  } = {},
) {
  const { plan = twoServers(), approve = true } = o;
  const w = await snapshotWorld(plan, {
    answer: () => {
      o.meanwhile?.();
      return approve;
    },
  });
  const app: FakeServerState = {
    containers: ["app", "mailer", "cron", "cache", "app-proxy"].map(container),
    ...o.app,
  };
  const data: FakeServerState = {
    containers: ["app", "mailer", "db"].map((name, at) => container(name, at + 5)),
    ...o.data,
  };
  const hosts = makeFakeHostFactory({ [SERVER_IPV4]: app, [DATA_IPV4]: data });
  const around = {
    remote: hosts.remote,
    otherApps: otherAppsStub(hosts.remote),
    github: w.services.github,
    randomHex: () => "1234567890ab",
    sleep: async () => {},
  };
  const run = (verb: MaintenanceVerb, more: Partial<MaintenanceOptions> = {}) =>
    maintainApp(w.deps, { verb, services: around, ...more });
  /** What each step did, in order. */
  const steps = () =>
    hosts.executed.flatMap(({ host, kind, command }) => {
      const server = host === DATA_IPV4 ? "data" : "app";
      if (/ stop-all/.test(command)) return ["stop-all"];
      if (kind !== "step") return [];
      if (command.includes("mktemp .maintenance")) return [`${server}: close`];
      if (/^rm -f \.maintenance/m.test(command)) return [`${server}: open`];
      if (/^ *(?:if .* then )?rm -f \.stopped(?:; fi)?$/m.test(command)) return [`${server}: wake`];
      const [, verb, services] =
        /^docker compose (up -d --no-deps|stop) ([a-z0-9][a-z0-9 -]*)$/m.exec(command) ?? [];
      return [`${server}: ${verb === "stop" ? "stop" : "start"} ${services}`];
    });
  const states = () =>
    Object.fromEntries(
      [app, data].flatMap((state, at) =>
        state.containers.map((c) => [`${c.service}@${at === 0 ? "app" : "data"}`, c.state]),
      ),
    );
  return { ...w, ...hosts, around, app, data, run, steps, states };
}

const caught = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It did not fail.");
    },
    (error: unknown) => error as { code: string; message: string; hint?: string },
  );

const CLOSING = [
  "app: close",
  "data: close",
  "app: stop app",
  "data: stop app",
  "app: stop mailer cron",
  "data: stop mailer",
];
const OPENING = [
  "app: start app",
  "data: start app",
  "app: start mailer cron",
  "data: start mailer",
  "data: open",
  "app: open",
];

describe("opscrew maintenance on (107)", () => {
  it("closes the front, then stops the web copies, then the workers and cron, on every server", async () => {
    const w = await world();
    const result = await w.run("on", { reason: "Moving to the new schema" });
    expect(w.steps()).toEqual(CLOSING);
    expect(w.states()).toEqual({
      "app@app": "exited",
      "mailer@app": "exited",
      "cron@app": "exited",
      "cache@app": "running",
      "app-proxy@app": "running",
      "app@data": "exited",
      "mailer@data": "exited",
      "db@data": "running",
    });
    const { closedAt } = w.app.closed as { closedAt: string };
    expect(w.app.closed).toMatchObject({ services: ["app", "mailer", "cron"] });
    expect(w.data.closed).toEqual({ ...(w.app.closed as object), services: ["app", "mailer"] });
    expect(result).toEqual({
      verb: "on",
      environment: "staging",
      closed: true,
      since: closedAt,
      reason: "Moving to the new schema",
      page: { source: "opscrew", sha256: sha256Hex(CLOSED_PAGE_HTML) },
      changed: true,
      summary: expect.stringContaining("Closed the app"),
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      servers: [
        { name: "app", services: ["app", "mailer", "cron"] },
        { name: "data", services: ["app", "mailer"] },
      ],
      warnings: [],
    });
    expect(w.app.closedPage).toBe(sha256Hex(CLOSED_PAGE_HTML));

    const [request] = w.handler.requests;
    if (request === undefined) throw new Error("nothing was asked");
    expect(isAppMaintenanceRequest(request)).toBe(true);
    expect(request.confirmPhrase).toBe(w.plan.app.name);
    expect(request.details).toContain("Visitors get OpsCrew's maintenance page");
    expect(request.details).toContain("which visitors never see: Moving to the new schema");
    expect(CLOSED_PAGE_HTML).not.toContain("schema");
  });

  it("sends the user's own page, and closes again with another page or reason since the same time", async () => {
    const w = await world();
    const path = maintenancePagePath(w.deps.paths);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "<h1>Back at noon</h1>");
    const first = await w.run("on", { reason: "The move" });
    expect(first.page).toEqual({
      source: "own",
      file: "opscrew/maintenance.html",
      sha256: sha256Hex("<h1>Back at noon</h1>"),
    });
    expect(w.handler.requests[0]?.details).toContain(
      `your page opscrew/maintenance.html (SHA-256 ${sha256Hex("<h1>Back at noon</h1>")})`,
    );

    await writeFile(path, '<h1>Back at one</h1><img src="/logo.png">');
    const second = await w.run("on");
    expect(second).toMatchObject({ closed: true, since: first.since, reason: "The move" });
    expect(w.app.closedPage).toBe(second.page?.sha256);
    expect(second.planHash).not.toBe(first.planHash);
    expect(second.warnings).toEqual([expect.stringContaining("loads /logo.png")]);
    expect(w.handler.requests[1]?.details).toContain(
      'which visitors never see (kept from before; `--reason ""` leaves it out): The move',
    );
    expect(w.handler.requests[0]?.details).not.toContain("kept from before");

    const third = await w.run("on", { reason: "" });
    expect(third.reason).toBeUndefined();
    expect(third.planHash).not.toBe(second.planHash);
    expect(w.handler.requests[2]?.details).not.toContain("Reason");
    expect(w.data.closed).not.toHaveProperty("reason");
  });

  it("asks nothing and changes nothing for a page that changed since the approved plan", async () => {
    const w = await world();
    const error = await caught(w.run("on", { approved: ["0".repeat(64)] }));
    expect(error).toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(error.message).toContain("maintenance page");
    expect(w.handler.requests).toEqual([]);
    expect(w.steps()).toEqual([]);
  });

  it("changes nothing without the approval", async () => {
    const w = await world({ approve: false });
    expect(await caught(w.run("on"))).toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(w.steps()).toEqual([]);
    expect(w.app.closed).toBeUndefined();
  });

  it.each([
    ["an older site", { app: { old: "site" as const } }, "The app's site on server app"],
    ["older programs", { data: { old: "programs" as const } }, "programs on server data"],
    [
      "a stopped app",
      { app: { marker: { stoppedAt: "2026-12-24T07:00:00Z", runId: "1-1" } } },
      "The app is stopped",
    ],
    ["a deploy on its way", { data: { locked: true } }, "on server data right now"],
    ["a canary", { app: { containers: ["app", "canary"].map(container) } }, "A canary of"],
    ["a server it can't reach", { data: { unreachable: true } }, "server data"],
  ])("refuses with %s, before any change", async (_what, servers, text) => {
    const w = await world(servers);
    const error = await caught(w.run("on"));
    expect(error.message).toContain(text);
    expect(error.message).toContain("Nothing was changed.");
    expect(w.handler.requests).toEqual([]);
    expect(w.steps()).toEqual([]);
  });

  it("says that a provision comes first when the servers are from an older OpsCrew", async () => {
    const w = await world({ app: { old: "site" } });
    expect((await caught(w.run("on"))).hint).toContain("opscrew provision");
  });

  it.each(["x".repeat(201), "two\nlines"])(
    "refuses a reason that isn't one short line",
    async (reason) => {
      const w = await world();
      expect(await caught(w.run("on", { reason }))).toMatchObject({ code: "INVALID_INPUT" });
      expect(w.steps()).toEqual([]);
    },
  );

  it("refuses targets it can't close, with what to do instead", async () => {
    expect(maintenanceRefusal(twoServers(), "")).toBeUndefined();
    for (const [plan, hint] of [
      [localPlan(), "opscrew stop"],
      [portainerPlan(), "opscrew stop"],
    ] as const) {
      expect(maintenanceRefusal(plan, " --env staging")).toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining(hint),
      });
    }
  });

  it("leaves the app closed when a server fails, names what still runs there, and finishes when run again", async () => {
    const w = await world();
    const silent = { exitCode: 255, stdout: "", stderr: "" };
    w.data.failStep = { has: "docker compose stop app", answer: silent };
    const error = await caught(w.run("on"));
    expect(error.message).toContain("on server data");
    expect(error.message).toContain("still closed");
    expect(error.message).toContain("app and mailer on data");
    expect(error.hint).toContain("opscrew maintenance on");
    expect(w.app.closed).toBeDefined();
    const since = (w.app.closed as { closedAt: string }).closedAt;

    w.data.failStep = undefined;
    const again = await w.run("on");
    expect(again.since).toBe(since);
    expect(Object.values(w.states()).filter((state) => state === "running")).toHaveLength(3);
  });

  it("stops when another `on` or `off` came first while it waited for its approval", async () => {
    const other = { closedAt: "2026-12-24T09:00:00Z", runId: "7-1" };
    const servers: { data?: FakeServerState } = {};
    const w = await world({
      meanwhile: () => {
        if (servers.data !== undefined) servers.data.closed = other;
      },
    });
    servers.data = w.data;
    const error = await caught(w.run("on"));
    expect(error.message).toContain(
      "Another `opscrew maintenance` closed or opened the app on server data meanwhile.",
    );
    // Nothing stops behind the back of the other one.
    expect(w.steps()).toEqual(["app: close"]);
    expect(w.data.closed).toBe(other);
  });

  it("changes nothing on a server whose containers aren't the approved ones any more", async () => {
    const servers: { app?: FakeServerState } = {};
    const w = await world({
      meanwhile: () => {
        const [web, ...rest] = servers.app?.containers ?? [];
        if (servers.app === undefined || web === undefined) return;
        servers.app.containers = [{ ...web, id: "f".repeat(24) }, ...rest];
      },
    });
    servers.app = w.app;
    expect(await caught(w.run("on"))).toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(w.steps()).toEqual([]);
    expect(w.app.closed).toBeUndefined();
  });

  it("runs nothing on an answer that isn't an approval of this plan's hash", async () => {
    const w = await world();
    // Another hash was approved, and the request says yes all the same.
    w.deps.approvals.request = async ({ kind, title }) => ({
      id: "1",
      kind,
      title,
      approved: true,
      approver: "test",
      decidedAt: "2026-12-24T10:00:00Z",
    });
    await caught(w.run("on"));
    expect(w.steps()).toEqual([]);
    expect(w.app.closed).toBeUndefined();
  });

  it("stops nothing on a server that something opened while it was being closed", async () => {
    const w = await world();
    const { remote } = w.around;
    const opening = (host: string) => {
      const shell = remote(host);
      return {
        ...shell,
        run: (...[command, o]: Parameters<typeof shell.run>) => {
          if (command.includes("docker compose stop app")) w.app.closed = undefined;
          return shell.run(command, o);
        },
      };
    };
    const error = await caught(w.run("on", { services: { ...w.around, remote: opening } }));
    expect(error.message).toContain("Something opened the app on server app while it was being");
    expect(w.states()["app@app"]).toBe("running");
  });

  it("refuses while servers on demand that left the plan may still run the app", async () => {
    const w = await world();
    await writePoolRecord(w.deps.paths, {
      ...POOL_RECORD,
      app: w.plan.app.name,
      environment: "staging",
    });
    const error = await caught(w.run("on"));
    expect(error.message).toContain("it does not close the app: copies there would go on running");
    expect(w.handler.requests).toEqual([]);
    expect(w.steps()).toEqual([]);
  });

  it("says that a container shows the page behind a load balancer, and none on a single server", async () => {
    const w = await world({ plan: balancedPlan() });
    await w.run("on");
    const { name } = w.plan.app;
    expect(w.handler.requests[0]?.details).toContain(
      `Behind the load balancer, a small container (${name}-closed-page) shows the page on app and data`,
    );
    const single = await world();
    await single.run("on");
    expect(single.handler.requests[0]?.details).not.toContain("closed-page");
  });

  it("stops the copies on servers created on demand before the workers", async () => {
    const plan = withCreatedCopies(splitStagingPlan(), { installed: true });
    const w = await world({
      plan,
      app: {
        containers: ["app", "mailer", "cache"].map(container),
        poolSlots: "slots 1 2 - 5\nweb-9 ready 12 used 1 2 - 0\njob-9 ready 13 used 1 2 - 0\nend",
      },
    });
    const result = await w.run("on");
    expect(w.steps()).toEqual(["app: close", "app: stop app", "stop-all", "app: stop mailer"]);
    expect(result.servers.map(({ name }) => name)).toEqual(["app", "web-9", "job-9"]);
    expect(w.handler.requests[0]?.details).toContain("web-9 and job-9");
  });
});

describe("opscrew maintenance off (107)", () => {
  it("starts and checks the web copies, then the workers and cron, and lets visitors in last", async () => {
    const w = await world();
    const { since } = await w.run("on", { reason: "The move" });
    w.executed.length = 0;
    const result = await w.run("off");
    expect(w.steps()).toEqual(OPENING);
    expect(result).toEqual({
      verb: "off",
      environment: "staging",
      closed: false,
      changed: true,
      summary: expect.stringContaining("Opened the app"),
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      servers: [
        { name: "app", services: ["app", "mailer", "cron"] },
        { name: "data", services: ["app", "mailer"] },
      ],
      warnings: [],
    });
    expect([w.app.closed, w.app.closedPage, w.data.closed]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(new Set(Object.values(w.states()))).toEqual(new Set(["running"]));
    const request = w.handler.requests.at(-1);
    if (request === undefined) throw new Error("nothing was asked");
    expect(isAppMaintenanceRequest(request)).toBe(true);
    expect(request.confirmPhrase).toBeUndefined();
    expect(request.details).toContain(`Closed since ${since}: The move.`);
  });

  it("opens an app whose service moves between its servers, so there is always a way out", async () => {
    const plan = twoServers();
    const moving = DeployPlanSchema.parse({
      ...plan,
      deployment: { ...plan.deployment, lastApplyAt: "2026-12-01T08:00:00.000Z" },
      move: { service: "db", from: "app", to: "data", step: "deployed", copy: "dump" },
    });
    const w = await world({
      plan: moving,
      app: { closed: { closedAt: "2026-12-24T08:00:00Z", runId: "1-1" } },
    });
    expect(await caught(w.run("on"))).toMatchObject({
      message: expect.stringContaining("moves between the app's servers"),
    });
    expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
  });

  describe("while the app moves to another server", () => {
    const CLOSED = { closedAt: "2026-12-24T08:00:00Z", runId: "1-1" };
    /** `shop` closed on its server, from which it moves: a cloud server, or the user's own. */
    const moving = async (from: "hetzner" | "own", more: Partial<Retarget> = {}) => {
      const plan = stagingPlan([]);
      const target = from === "own" ? targetOf("own") : plan.target;
      const w = await world({
        plan: DeployPlanSchema.parse({
          ...plan,
          target: targetOf("digitalocean"),
          retarget: {
            from: { target, deploy: plan.deploy },
            step: "deployed",
            startedAt: "2026-12-24T07:00:00.000Z",
            ...more,
          },
        }),
        app: { containers: ["app"].map(container), closed: CLOSED, closedPage: "c".repeat(64) },
      });
      await ensureDeployKey(w.deps.paths, w.deps.redactor);
      const own: OwnServerConnectionInput = {
        host: SERVER_IPV4,
        port: 22,
        user: "root",
        agent: true,
        reachable: true,
        serve: "dns-only",
      };
      await updateServerAddresses(w.deps.paths, (current) => ({
        ...current,
        retarget: {
          from: { ipv4: SERVER_IPV4 },
          next: { ipv4: "198.51.100.30" },
          ...(from === "own" ? { fromOwn: own } : {}),
        },
      }));
      return w;
    };

    it.each(["hetzner", "own"] as const)(
      "opens it on the server it moves from (%s), as the way out before the window",
      async (from) => {
        const w = await moving(from);
        expect(await caught(w.run("on"))).toMatchObject({
          message: expect.stringContaining("is in progress"),
        });
        expect(w.steps()).toEqual([]);
        expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
        expect(w.steps()).toEqual(["app: start app", "app: open"]);
        expect(new Set(w.executed.map(({ host }) => host))).toEqual(new Set([SERVER_IPV4]));
        expect(w.app.closed).toBeUndefined();
      },
    );

    it.each([
      { oldAppStoppedAt: "2026-12-24T07:30:00.000Z" },
      { step: "migrated" as const },
      { step: "switched" as const },
      { lost: { confirmedAt: "2026-12-24T07:30:00.000Z", proof: "silent" as const } },
    ])("stays refused once the old server no longer serves the app (%j)", async (more) => {
      const w = await moving("hetzner", more);
      expect(await caught(w.run("off"))).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("is in progress"),
      });
      expect(w.executed).toEqual([]);
      expect(w.app.closed).toEqual(CLOSED);
    });
  });

  it("does nothing for an app that isn't closed", async () => {
    const w = await world();
    expect(await w.run("off")).toEqual({
      verb: "off",
      environment: "staging",
      closed: false,
      changed: false,
      summary: expect.stringContaining("is not closed"),
      servers: [],
      warnings: [],
    });
    expect(w.handler.requests).toEqual([]);
  });

  it("opens nothing when a copy fails its check, names it, and stops what started", async () => {
    const w = await world();
    await w.run("on");
    w.executed.length = 0;
    w.data.failStep = {
      has: "docker compose up -d --no-deps app",
      answer: { exitCode: 78, stdout: "failed app\n", stderr: "" },
    };
    const error = await caught(w.run("off"));
    expect(error.message).toContain(
      "Could not start a healthy web copy on server data: app failed.",
    );
    expect(error.message).toContain("still closed");
    expect(error.hint).toContain("opscrew maintenance off");
    expect(w.steps()).toEqual([
      "app: start app",
      "data: start app",
      "app: stop app",
      "data: stop app",
    ]);
    expect(w.app.closed).toBeDefined();
    expect(w.states()["app@app"]).toBe("exited");

    w.data.failStep = undefined;
    expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
  });

  it.each([
    ["the web copy", "docker compose up -d --no-deps app", ["app: stop app", "data: stop app"]],
    [
      "a worker",
      "docker compose up -d --no-deps mailer",
      ["app: stop app mailer cron", "data: stop app mailer"],
    ],
  ])(
    "stops %s it can't tell the end of, not only what it knows started",
    async (_what, has, stops) => {
      const w = await world();
      await w.run("on");
      w.executed.length = 0;
      // The server did what it was asked, and the answer never came.
      w.data.failStep = { has, answer: { exitCode: 255, stdout: "", stderr: "" }, after: true };
      const error = await caught(w.run("off"));
      expect(error.message).toContain("still closed");
      expect(error.message).not.toContain("Still running");
      expect(w.steps().slice(-2)).toEqual(stops);
      const own = Object.entries(w.states()).filter(([name]) => /^(app|mailer|cron)@/.test(name));
      expect(new Set(own.map(([, state]) => state))).toEqual(new Set(["exited"]));
    },
  );

  it("stops every worker of a server whose first step failed at one of them", async () => {
    const plan = twoServers();
    const w = await world({
      plan: DeployPlanSchema.parse({ ...plan, app: { ...plan.app, servers: undefined } }),
      data: { containers: ["mailer", "db"].map((name, at) => container(name, at + 5)) },
    });
    await w.run("on");
    const answer = { exitCode: 78, stdout: "failed mailer\n", stderr: "" };
    w.data.failStep = { has: "docker compose up -d --no-deps mailer", answer, after: true };
    const error = await caught(w.run("off"));
    expect(error.message).toContain("mailer failed");
    expect(error.message).not.toContain("Still running");
    expect(w.states()["mailer@data"]).toBe("exited");
  });

  it("says which servers are open when the connection breaks while visitors are let in", async () => {
    const w = await world({ plan: balancedPlan() });
    await w.run("on");
    // It opened the server, and the answer never came.
    w.data.failStep = {
      has: "rm -f .maintenance",
      answer: { exitCode: 255, stdout: "", stderr: "" },
      after: true,
    };
    const error = await caught(w.run("off"));
    expect(error.message).toContain("The app is open on data and still closed on app.");
    expect(error.message).not.toContain("The app is still closed");
    // What serves visitors keeps running.
    expect(w.states()["app@data"]).toBe("running");

    w.data.failStep = undefined;
    expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
  });

  it("stops the web and workers again on a server whose last step fails", async () => {
    const w = await world();
    await w.run("on");
    w.app.failStep = {
      has: "rm -f .maintenance",
      answer: { exitCode: 78, stdout: "failed app-proxy\n", stderr: "" },
    };
    const error = await caught(w.run("off"));
    expect(error.message).toContain("still closed");
    expect(error.message).not.toContain("unknown on");
    expect(w.states()).toMatchObject({ "app@app": "exited", "mailer@app": "exited" });
    // The other server was opened first: what runs there is said, since visitors get the page.
    expect(error.message).toContain("Still running: app and mailer on data");
    w.app.failStep = undefined;
    expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
  });

  it("names what still runs on a server that stays closed when it can't be stopped again", async () => {
    const w = await world({ plan: balancedPlan() });
    await w.run("on");
    w.app.failStep = {
      has: "rm -f .maintenance",
      get answer() {
        w.app.failStep = {
          has: "docker compose stop",
          answer: { exitCode: 1, stdout: "", stderr: "" },
        };
        return { exitCode: 78, stdout: "failed app-proxy\n", stderr: "" };
      },
    };
    const error = await caught(w.run("off"));
    expect(error.message).toContain("The app is open on data and still closed on app.");
    expect(error.message).toContain("Still running: app, mailer and cron on app.");
    // Visitors get in on `data`: what runs there belongs there.
    expect(error.message).not.toMatch(/Still running:.* on data/);
    expect(w.states()["app@data"]).toBe("running");
  });

  it("leaves alone what a server opened before serves, when another one fails", async () => {
    const w = await world({ plan: balancedPlan() });
    await w.run("on");
    w.data.failStep = {
      has: "rm -f .maintenance",
      answer: { exitCode: 255, stdout: "", stderr: "" },
      after: true,
    };
    await caught(w.run("off"));
    w.data.failStep = undefined;
    w.app.failStep = {
      has: "docker compose up -d --no-deps mailer",
      answer: { exitCode: 78, stdout: "failed mailer\n", stderr: "" },
    };
    await caught(w.run("off"));
    expect(w.states()).toMatchObject({
      "app@data": "running",
      "mailer@data": "running",
      "app@app": "exited",
      "mailer@app": "exited",
    });
  });

  it("leaves alone what it just opened there, also when the marker there couldn't be read", async () => {
    const w = await world({ plan: balancedPlan() });
    await w.run("on");
    w.data.closed = "unreadable";
    w.app.failStep = {
      has: "rm -f .maintenance",
      answer: { exitCode: 78, stdout: "failed app-proxy\n", stderr: "" },
    };
    const error = await caught(w.run("off"));
    expect(error.message).toContain("The app is open on data and still closed on app.");
    expect(w.states()).toMatchObject({ "app@data": "running", "app@app": "exited" });
  });

  it("opens nothing once another `off` or `on` came first", async () => {
    const servers: { app?: FakeServerState } = {};
    const w = await world({
      meanwhile: () => {
        if (typeof servers.app?.closed === "object") {
          servers.app.closed = { ...servers.app.closed, runId: "7-1" };
        }
      },
    });
    await w.run("on");
    servers.app = w.app;
    w.executed.length = 0;
    const error = await caught(w.run("off"));
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Another `opscrew maintenance`"),
    });
    expect(w.steps()).toEqual([]);
    expect(w.states()["app@app"]).toBe("exited");
  });

  const stoppedAt = { stoppedAt: "2026-12-24T07:00:00Z", runId: "1-1" };

  it("opens an app that `opscrew stop` stopped on one of its servers too, databases first", async () => {
    const w = await world();
    await w.run("on");
    w.data.marker = stoppedAt;
    w.data.containers = w.data.containers.map((c) => ({ ...c, state: "exited" }));
    w.executed.length = 0;
    expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
    expect(w.steps()).toEqual(["data: wake", ...OPENING]);
    // A line of its own, so the step fails when they can't start (#773).
    const wake = w.executed.find(({ command }) => command.includes("$_wake_svcs"));
    expect(wake?.command).toMatch(/^ *docker compose start --wait \$_wake_svcs$/m);
    expect(w.data.marker).toBeUndefined();
    expect(new Set(Object.values(w.states()))).toEqual(new Set(["running"]));
    expect(w.handler.requests.at(-1)?.details).toContain(
      "`opscrew stop` stopped the app on data too: its databases start there first.",
    );
  });

  it("starts the databases on a server of their own, which a cut `opscrew stop` left stopped", async () => {
    const w = await world({
      plan: splitStagingPlan(),
      app: { containers: ["app", "cache"].map(container) },
      data: { containers: ["db"].map(container) },
    });
    await w.run("on");
    for (const state of [w.app, w.data]) state.marker = stoppedAt;
    w.data.containers = w.data.containers.map((c) => ({ ...c, state: "exited" }));
    w.executed.length = 0;
    expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
    expect(w.steps().slice(0, 2).sort()).toEqual(["app: wake", "data: wake"]);
    expect(w.steps().slice(2)).toEqual(["app: start app", "app: open"]);
    expect([w.app.marker, w.data.marker]).toEqual([undefined, undefined]);
    expect(w.states()["db@data"]).toBe("running");
  });

  it("opens the app when GitHub can't say whether a deploy runs, and says so before the approval", async () => {
    const w = await world();
    await w.run("on");
    const github = {
      ...w.services.github,
      listWorkflowRuns: async () => {
        throw new Error("GitHub answered 503.");
      },
    } as unknown as NonNullable<typeof w.services.github>;
    const text = "OpsCrew couldn't ask GitHub whether a deploy runs (GitHub answered 503)";
    expect((await caught(w.run("on", { services: { ...w.around, github } }))).message).toContain(
      "GitHub answered 503",
    );
    const result = await w.run("off", { services: { ...w.around, github } });
    expect(result).toMatchObject({ closed: false, changed: true });
    expect(result.warnings).toEqual([expect.stringContaining(text)]);
    expect(w.handler.requests.at(-1)?.details).toContain(`Warning: ${text}`);
    expect(w.deps.reporter.text()).toContain(text);
  });

  it("still waits for a deploy that GitHub says runs", async () => {
    const w = await world();
    await w.run("on");
    const github = fakeRuns([
      { status: "in_progress", htmlUrl: "https://github.com/acme/shop/actions/runs/8" },
    ]);
    const error = await caught(w.run("off", { services: { ...w.around, github } }));
    expect(error.message + error.hint).toContain("actions/runs/8");
    expect(w.app.closed).toBeDefined();
  });

  it("opens nothing on data an unfinished restore left, and says how that goes back", async () => {
    const w = await world();
    await w.run("on");
    w.executed.length = 0;
    w.app.held = "restore data:db=20261107T120000Z";
    const error = await caught(w.run("off"));
    expect(error.message).toContain("A restore holds the app on server app.");
    expect(error.hint).toContain("`opscrew restore 20261107T120000Z` (db)");
    expect(w.steps()).toEqual([]);
    expect(w.app.closed).toBeDefined();

    w.app.held = undefined;
    expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
  });

  it("goes on after it was cut while it opened: only the page was left", async () => {
    const w = await world({ app: { closedPage: "a".repeat(64) } });
    expect(await w.run("off")).toMatchObject({ closed: false, changed: true });
    expect(w.app.closedPage).toBeUndefined();
  });

  it("leaves what the autoscaler had stopped to the autoscaler, and doesn't list it as starting", async () => {
    const w = await world({ app: { activeCopies: ["app"], activeWorkers: { mailer: ["app"] } } });
    await w.run("on");
    w.executed.length = 0;
    const result = await w.run("off");
    expect(w.steps()).toEqual([
      "app: start app",
      "app: start mailer cron",
      "data: open",
      "app: open",
    ]);
    expect(w.states()).toMatchObject({ "app@data": "exited", "mailer@data": "exited" });
    const details = w.handler.requests.at(-1)?.details ?? "";
    expect(details).toContain("1. The web copies start on app,");
    expect(details).toContain("2. The workers and cron start: mailer and cron on app.");
    expect(result.servers).toEqual([
      { name: "app", services: ["app", "mailer", "cron"] },
      { name: "data", services: [] },
    ]);
  });

  it("starts nothing on encrypted data that is locked after a restart", async () => {
    const dataEncryption = { backing: "file", sizeGb: 20 };
    const w = await world({
      plan: stagingPlan([], { fields: { dataEncryption } }),
      app: { containers: ["app"].map(container) },
    });
    await w.run("on");
    w.executed.length = 0;
    const error = await caught(w.run("off"));
    expect(error.message).toContain("is locked after a restart");
    expect(error.hint).toContain("opscrew unlock");
    expect(w.handler.requests).toHaveLength(1);
    expect(w.steps()).toEqual([]);
    expect(w.app.closed).toBeDefined();
  });

  it("opens an app with no other server", async () => {
    const w = await world({
      plan: stagingPlan([]),
      app: { containers: ["app"].map(container) },
    });
    await w.run("on");
    w.executed.length = 0;
    await w.run("off");
    expect(w.steps()).toEqual(["app: start app", "app: open"]);
  });

  it("has nothing to open on a server the plan got since, and none of its containers", async () => {
    const w = await world({ data: { containers: [] } });
    w.app.closed = { closedAt: "2026-12-24T08:00:00Z", runId: "1-1" };
    await w.run("off");
    expect(w.steps()).toEqual(["app: start app", "app: start mailer cron", "app: open"]);
  });
});

describe("isAppMaintenanceRequest (107)", () => {
  it("takes only the command's own requests", async () => {
    const w = await world();
    await w.run("on");
    const [request] = w.handler.requests;
    if (request === undefined) throw new Error("nothing was asked");
    const { confirmPhrase: _name, ...unnamed } = request;
    expect(isAppMaintenanceRequest(unnamed)).toBe(false);
    expect(isAppMaintenanceRequest({ ...request, kind: "promote" })).toBe(false);
    expect(isAppMaintenanceRequest({ ...request, planHash: "b".repeat(64) })).toBe(false);
    expect(isAppMaintenanceRequest({ ...request, title: "Something else" })).toBe(false);
  });
});
