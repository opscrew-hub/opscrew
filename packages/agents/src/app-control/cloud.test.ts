/** `opscrew start`, `stop` and `restart` of an app on AWS, Azure or Google Cloud (feature 110). */
import type { FetchLike, ManagedCloudConnector } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import {
  CLOUD_FACTS,
  fakeStops,
  MANAGED_CLOUDS,
  managedCloudProject,
  type ScriptedApprovalHandler,
  ScriptedRunner,
  type TestPhaseDeps,
  writeManagedState,
} from "../testing";
import { makeFakeHostFactory, otherAppsStub } from "./__fixtures__/hosts";
import { isAppControlRequest } from "./plan";
import { controlApp } from "./run";

/** The plan with a worker of two copies and a job. */
const withProcesses = (plan: DeployPlan) =>
  DeployPlanSchema.parse({
    ...plan,
    processes: {
      ...plan.processes,
      workers: [{ name: "mailer", command: "node m.js", source: "user", count: 2 }],
      cron: [{ name: "report", schedule: "@daily", command: "node r.js" }],
    },
  });

const asks = (deps: TestPhaseDeps) => (deps.approvalHandler as ScriptedApprovalHandler).requests;
const answered: FetchLike = async () => new Response("ok");

/** Git of a repository on GitHub, where a stop looks for a deploy. */
const onGitHub = () =>
  new ScriptedRunner((command, args) => ({
    exitCode: 0,
    stdout: command === "git" && args.includes("origin") ? "https://github.com/acme/shop.git" : "",
    stderr: "",
  }));

async function project(
  id: (typeof MANAGED_CLOUDS)[number],
  parts: Parameters<typeof fakeStops>[0] = { app: "on", mailer: "on", report: "on" },
  answers: Partial<ManagedCloudConnector> = {},
  domain = "shop.example.com",
) {
  const stops = fakeStops(parts);
  const made = await managedCloudProject(id, {
    edit: (plan) => withProcesses(domain === "" ? plan : { ...plan, dns: { ...plan.dns, domain } }),
    cloud: { ...stops.cloud, ...answers },
  });
  made.deps.fetch = answered;
  made.deps.runner = onGitHub();
  let now = 0;
  const services = {
    ...made.services,
    github: { listWorkflowRuns: async () => [] },
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  const control = (
    verb: "start" | "stop" | "restart",
    more: Partial<Parameters<typeof controlApp>[1]> = {},
  ) => controlApp(made.deps, { verb, services, ...more });
  const before = asks(made.deps).length;
  return {
    ...made,
    ...stops,
    control,
    asked: stops.asked,
    asks: () => asks(made.deps).slice(before),
  };
}

describe.each(MANAGED_CLOUDS)("an app on %s", (id) => {
  const { name } = CLOUD_FACTS[id];

  it("stops as a whole once its name is typed, and starts as the plan has it", async () => {
    const { control, parts, asked, asks, deps } = await project(id);
    const stopped = await control("stop");
    expect(stopped).toMatchObject({ changed: true, checked: false });
    expect(parts).toEqual({ app: "off", mailer: "off", report: "off" });
    const [request] = asks();
    expect(request).toMatchObject({
      kind: "remote-exec",
      title: "Stop the app shop-api in prod",
      confirmPhrase: "shop-api",
      planHash: stopped.planHash,
    });
    if (request === undefined) throw new Error("nothing was asked");
    // What `--approve <hash>` and the plan-only run know it by.
    expect(isAppControlRequest(request)).toBe(true);
    expect(isAppControlRequest({ ...request, planHash: "b".repeat(64) })).toBe(false);
    expect(request.details).toContain("the worker mailer: on");
    expect(request.details).toContain("the schedule of the job report: on");
    expect(request.details).toContain("account-1");
    expect(JSON.stringify(deps.audit)).toContain(stopped.planHash);

    // Asked again it changes nothing, and asks nothing.
    expect(await control("stop")).toMatchObject({ nothingToDo: true });
    expect(asks()).toHaveLength(1);

    const started = await control("start");
    expect(started).toMatchObject({ changed: true, checked: true });
    expect(asks().at(-1)?.confirmPhrase).toBeUndefined();
    expect(asked).toEqual([
      "stop",
      { web: { copies: 1 }, workers: { mailer: { copies: 2 } }, jobs: { report: {} } },
    ]);
    expect(await control("start")).toMatchObject({ nothingToDo: true });
  });

  it("restarts all of it, and starts only what is off", async () => {
    const { control, asked, parts } = await project(id);
    await control("restart");
    expect(asked).toEqual(["stop", expect.objectContaining({ web: { copies: 1 } })]);
    asked.length = 0;
    parts.mailer = "off";
    await control("start");
    expect(asked).toEqual([{ workers: { mailer: { copies: 2 } } }]);
  });

  it("changes nothing without the approval, or when the app changed since the plan", async () => {
    const { control, asked, asks, deps, parts } = await project(id);
    const plan = await control("stop");
    parts.app = "on";
    asked.length = 0;
    await expect(control("stop", { approved: ["0".repeat(64)] })).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
    });
    // The hash of an earlier stop, when all three were on.
    await expect(control("stop", { approved: [plan.planHash ?? ""] })).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
    });
    const request = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = async (asked) => {
      const decision = await request(asked);
      parts.mailer = "on";
      return decision;
    };
    await expect(control("stop")).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    deps.approvals.request = async ({ kind, title }) => ({
      id: "one",
      kind,
      title,
      approved: false,
      approver: "x",
      decidedAt: "",
    });
    await expect(control("stop")).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(asked).toEqual([]);
    expect(asks()).toHaveLength(2);
  });

  it("refuses one service, an app that isn't there, and a cloud that doesn't say", async () => {
    const { control, parts, asks } = await project(id);
    await expect(control("stop", { service: "mailer" })).rejects.toThrow(
      `On ${name}, OpsCrew starts and stops the whole app`,
    );
    parts.app = "missing";
    await expect(control("stop")).rejects.toThrow(`${name} has no shop-api for prod`);
    const silent = await project(id, undefined, {
      appParts: async () => {
        throw new Error("HTTP 503");
      },
    });
    await expect(silent.control("stop")).rejects.toThrow("HTTP 503");
    expect([...asks(), ...silent.asks(), ...silent.asked]).toEqual([]);
  });

  it("goes on with a stop that was cut off while a job's run was under way", async () => {
    const parts: Parameters<typeof fakeStops>[0] = { app: "on", mailer: "on", report: "on" };
    const { cloud } = fakeStops(parts);
    let run = true;
    let fails = true;
    const { control, asks, deps } = await project(id, undefined, {
      ...cloud,
      appParts: async (app) =>
        (await cloud.appParts(app)).map((part) =>
          run && part.kind === "job" && part.state === "off"
            ? { ...part, left: "a run of it is still under way" }
            : part,
        ),
      stopApp: async (app) => {
        await cloud.stopApp(app);
        if (fails) throw new Error("it still runs");
        run = false;
      },
    });
    await expect(control("stop")).rejects.toThrow("it still runs");
    expect(parts).toEqual({ app: "off", mailer: "off", report: "off" });
    fails = false;
    expect(await control("stop")).toMatchObject({ changed: true });
    expect(run).toBe(false);
    expect(asks().at(-1)?.details).toContain(
      "the schedule of the job report: off, but a run of it is still under way",
    );
    expect(await control("stop")).toMatchObject({ nothingToDo: true });
    expect(asks()).toHaveLength(2);
    expect(deps.reporter.text()).toContain("goes on with the rest");
  });

  it("changes nothing when a deploy started while the approval waited", async () => {
    const { control, asked, deps, services, asks } = await project(id);
    const running = {
      id: 7,
      name: "Deploy",
      status: "in_progress",
      conclusion: null,
      headSha: "abc",
      createdAt: "2026-12-26T09:00:00Z",
      htmlUrl: "https://github.com/acme/shop/actions/runs/7",
    };
    let deploys = false;
    const github = { listWorkflowRuns: async () => (deploys ? [running] : []) };
    const request = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = async (what) => {
      const decision = await request(what);
      deploys = true;
      return decision;
    };
    await expect(control("stop", { services: { ...services, github } as never })).rejects.toThrow(
      "actions/runs/7",
    );
    expect(asks()).toHaveLength(1);
    expect(asked).toEqual([]);
  });

  it("says when the app doesn't answer after a start", async () => {
    const { control, deps, parts } = await project(id);
    parts.app = "off";
    deps.fetch = async () => new Response("no", { status: 503 });
    await expect(control("start")).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(/^Started the app .*, but the app did not answer: /),
      hint: expect.stringContaining("opscrew logs"),
    });
  });

  it("doesn't say that the app answers when it knows no address to ask", async () => {
    const { control, parts } = await project(id, undefined, {}, "");
    parts.app = "off";
    const started = await control("start");
    expect(started).toMatchObject({ changed: true, checked: false });
    expect(started.summary).toContain("knows no address");
  });

  it("doesn't say that the app answers where Cloudflare Access's login page does (#756)", async () => {
    const { control, deps, parts } = await project(id);
    const location = "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com";
    deps.fetch = async () => new Response(null, { status: 302, headers: { location } });
    parts.app = "off";
    const started = await control("start");
    expect(started).toMatchObject({ changed: true, checked: false });
    expect(started.summary).toMatch(
      /says that it runs\. https:\S+ sends a visitor without a login to Cloudflare Access, so the app itself couldn't be asked from outside\. Log in there/,
    );
    expect(started.summary).not.toContain("the app answers");
  });

  it("says that some may have changed when a step fails", async () => {
    const { control, deps } = await project(id, undefined, {
      stopApp: async () => {
        throw new Error("quota");
      },
    });
    await expect(control("stop")).rejects.toThrow("quota");
    expect(deps.reporter.text()).toContain("Some of the app may have changed already");
  });
});

describe("an app on an EC2 server of AWS", () => {
  it("stops and starts as on a server OpsCrew created", async () => {
    const address = "203.0.113.10";
    const { deps, plan, cloud } = await managedCloudProject("aws", {
      setFlags: ["compute.service=ec2-compose"],
      deployed: false,
      facts: { services: [] },
    });
    deps.fetch = answered;
    deps.runner = onGitHub();
    await writeManagedState(deps, plan);
    await recordServerAddress(deps.paths, { ipv4: address });
    const { remote, executed } = makeFakeHostFactory({
      [address]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "running",
            startedAt: "2026-12-26T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
      },
    });
    const services = {
      remote,
      otherApps: otherAppsStub(remote),
      github: { listWorkflowRuns: async () => [] },
    };
    expect(await controlApp(deps, { verb: "stop", services })).toMatchObject({ changed: true });
    expect(await controlApp(deps, { verb: "start", services })).toMatchObject({ changed: true });
    expect(executed.filter(({ kind }) => kind === "apply")).toHaveLength(2);
    expect(cloud.calls).toEqual([]);
  });
});
