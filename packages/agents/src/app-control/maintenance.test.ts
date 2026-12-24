/**
 * `opscrew maintenance on` and `off` (feature 107) against fake servers: what is asked, in which order
 * the servers change, and that an app a step failed on stays closed until the same command finishes.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { CLOSED_PAGE_HTML } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { localPlan } from "../localhost/__fixtures__/computer";
import {
  DATA_IPV4,
  snapshotWorld,
  splitStagingPlan,
  stagingPlan,
} from "../snapshot/__fixtures__/world";
import { portainerPlan, SERVER_IPV4 } from "../testing";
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

// A plan with a pool can't be saved until T10008 turns it on.
vi.mock("@opscrew/plan-schema", async (original) => {
  const { onDemandArtifacts } = await import("../testing/on-demand-artifacts");
  return onDemandArtifacts(await original<typeof import("@opscrew/plan-schema")>());
});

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

async function world(
  o: {
    plan?: DeployPlan;
    app?: Partial<FakeServerState>;
    data?: Partial<FakeServerState>;
    approve?: boolean;
  } = {},
) {
  const { plan = twoServers(), approve = true } = o;
  const w = await snapshotWorld(plan, { answer: () => approve });
  const app: FakeServerState = {
    containers: ["app", "mailer", "cron", "cache", "app-proxy"].map(container),
    ...o.app,
  };
  const data: FakeServerState = {
    containers: ["app", "mailer", "db"].map((name, at) => container(name, at + 5)),
    ...o.data,
  };
  const hosts = makeFakeHostFactory({ [SERVER_IPV4]: app, [DATA_IPV4]: data });
  const run = (verb: MaintenanceVerb, more: Partial<MaintenanceOptions> = {}) =>
    maintainApp(w.deps, {
      verb,
      services: {
        remote: hosts.remote,
        otherApps: otherAppsStub(hosts.remote),
        github: w.services.github,
        randomHex: () => "1234567890ab",
        sleep: async () => {},
      },
      ...more,
    });
  /** What each step did, in order. */
  const steps = () =>
    hosts.executed.flatMap(({ host, kind, command }) => {
      const server = host === DATA_IPV4 ? "data" : "app";
      if (/ stop-all/.test(command)) return ["stop-all"];
      if (kind !== "step") return [];
      if (command.includes("mktemp .maintenance")) return [`${server}: close`];
      if (/^rm -f \.maintenance/m.test(command)) return [`${server}: open`];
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
  return { ...w, ...hosts, app, data, run, steps, states };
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
    expect(w.steps()).toEqual(["app: start app", "data: start app", "app: stop app"]);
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

  it("leaves a copy the autoscaler had stopped to the autoscaler", async () => {
    const plan = stagingPlan([]);
    const w = await world({ plan, app: { containers: ["app"].map(container) } });
    await w.run("on");
    w.executed.length = 0;
    await w.run("off");
    expect(w.steps()).toEqual(["app: start app", "app: open"]);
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
