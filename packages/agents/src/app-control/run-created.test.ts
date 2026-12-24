/**
 * `opscrew stop`, `start` and `restart` with copies on servers created on demand (100, T10020):
 * only the app's own server reaches those, so it stops them; a start leaves them to the autoscaler.
 */
import type { CommandResult } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { DATA_IPV4, snapshotWorld, splitStagingPlan } from "../snapshot/__fixtures__/world";
import { SERVER_IPV4 } from "../testing";
import { withCreatedCopies } from "../testing/on-demand";
import { type FakeServerState, makeFakeHostFactory, otherAppsStub } from "./__fixtures__/hosts";
import type { AppControlVerb } from "./plan";
import { controlApp } from "./run";

// A plan with a pool can't be saved until T10008 turns it on.
vi.mock("@opscrew/plan-schema", async (original) => {
  const { onDemandArtifacts } = await import("../testing/on-demand-artifacts");
  return onDemandArtifacts(await original<typeof import("@opscrew/plan-schema")>());
});

const container = (service: string, at: number) => ({
  id: String(at).repeat(24),
  service,
  state: "running",
  startedAt: "2026-12-11T08:00:00Z",
  image: "sha256:111111111111",
});
/** Both created servers have a copy. */
const SLOTS = "slots 1 2 - 5\nweb-9 ready 12 used 1 2 - 0\njob-9 ready 13 used 1 2 - 0\nend";

/** `shop` in staging with web copies and workers on created servers, and its database on `data`. */
async function world(
  o: { plan?: DeployPlan; app?: Partial<FakeServerState>; approve?: boolean } = {},
) {
  const { plan = withCreatedCopies(splitStagingPlan(), { installed: true }), approve = true } = o;
  const w = await snapshotWorld(plan, { answer: () => approve });
  w.deps.fetch = async () => new Response("ok", { status: 200 });
  const hosts = makeFakeHostFactory({
    [SERVER_IPV4]: {
      containers: ["app", "mailer", "cache"].map(container),
      ...(plan.scaling?.pool === undefined ? {} : { poolSlots: SLOTS }),
      ...o.app,
    },
    [DATA_IPV4]: { containers: [container("db", 9)] },
  });
  const slept: number[] = [];
  const control = (verb: AppControlVerb, service?: string) =>
    controlApp(w.deps, {
      verb,
      ...(service === undefined ? {} : { service }),
      services: {
        remote: hosts.remote,
        otherApps: otherAppsStub(hosts.remote),
        github: w.services.github,
        sleep: async (ms) => {
          slept.push(ms);
        },
      },
    });
  /** What changed something, in order, each with the services it stopped and started. */
  const changes = () =>
    hosts.executed.flatMap(({ host, kind, command }) => {
      const server = host === DATA_IPV4 ? "data" : "app";
      const stopAll = /created-copies\.sh (shop\S* stop-all.*)$/.exec(command)?.[1];
      if (stopAll !== undefined) return [stopAll.replace(/^\S+ /, "")];
      if (kind !== "apply") return [];
      const steps = [...command.matchAll(/docker compose (stop|start|restart)([^\n;&|]*)/g)];
      return [`${server}: ${[...new Set(steps.map(([, verb]) => verb))].join(", ")}`];
    });
  return { ...w, ...hosts, control, changes, slept };
}

const caught = (promise: Promise<unknown>) => promise.catch((error: unknown) => error);

describe("opscrew stop with copies on created servers", () => {
  it("stops them after the app's processes and before its databases", async () => {
    const w = await world();
    const result = await w.control("stop");
    expect(w.changes()).toEqual(["app: stop", "stop-all", "app: stop", "data: stop"]);
    const [first, last] = w.executed.filter(({ kind }) => kind === "apply");
    expect(first?.command).toContain("mailer");
    expect(first?.command).not.toMatch(/compose stop[^\n]*cache/);
    expect(last?.command).toMatch(/compose stop[^\n]*cache/);
    expect(result.servers).toEqual(["app", "web-9", "job-9", "data"]);
    const [request] = w.handler.requests;
    expect(request?.details).toContain(
      "The copies on servers created on demand (web-9 and job-9) stop after the app's own, a worker once its job is done (10 minutes at most), and those servers are deleted.",
    );
    expect(w.deps.audit.entries.map(({ action }) => action)).toContain(
      "stop the copies on servers created on demand",
    );
  });

  it("waits for a worker's last job, and goes on without a server that doesn't answer", async () => {
    const said = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
    const w = await world({
      app: {
        stopAll: [said("warning: mailer on job-9 still finishes what it was doing.\n"), said("")],
      },
    });
    await w.control("stop");
    expect(w.changes()).toEqual(["app: stop", "stop-all", "stop-all", "app: stop", "data: stop"]);
    expect(w.slept).toHaveLength(1);
    expect(w.deps.reporter.text()).not.toContain("still finishes");

    const silent = await world({
      app: { stopAll: [{ exitCode: 255, stdout: "", stderr: "" }] },
    });
    await silent.control("stop");
    expect(silent.changes()).toEqual(["app: stop", "stop-all", "app: stop", "data: stop"]);
    expect(silent.deps.reporter.text()).toContain(
      "OpsCrew doesn't know whether each copy on a created server has stopped",
    );
  });

  it("changes nothing without the approval, nor while nothing says which servers there are", async () => {
    const refused = await world({ approve: false });
    expect(await caught(refused.control("stop"))).toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(refused.changes()).toEqual([]);

    const unreadable = await world({ app: { poolSlots: "slots 1 2 - 5\nweb-9 rea" } });
    expect(await caught(unreadable.control("stop"))).toMatchObject({
      message: expect.stringContaining("can't read which servers on demand have a copy"),
    });
    expect(unreadable.changes()).toEqual([]);
  });

  it("doesn't stop their service alone: the autoscaler would make one again", async () => {
    const w = await world();
    expect(await caught(w.control("stop", "app"))).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "app also runs on servers created on demand (web-9), so stopping it alone would not last: the autoscaler makes one again when the load asks for it. Nothing was changed.",
      hint: expect.stringContaining("Stop the whole app instead: `opscrew stop"),
    });
    expect(w.changes()).toEqual([]);
  });
});

describe("opscrew restart and start with copies on created servers", () => {
  it("restarts the app once they have stopped", async () => {
    const w = await world();
    const result = await w.control("restart");
    expect(w.changes()[0]).toBe("stop-all");
    expect(w.changes().slice(1).join()).not.toContain("stop-all");
    expect(result.servers).toEqual(expect.arrayContaining(["app", "web-9", "job-9", "data"]));
    expect(w.handler.requests[0]?.details).toContain(
      "First the copies on servers created on demand (web-9 and job-9) stop, a worker once its job is done (10 minutes at most), and those servers are deleted: the autoscaler makes new ones when the load asks for them.",
    );
  });

  it("stops only the copies of the service that restarts", async () => {
    const w = await world({ app: { activeWorkers: { mailer: ["app"] } } });
    await w.control("restart", "mailer");
    expect(w.changes()).toEqual(["stop-all mailer", "app: restart"]);
    expect(w.handler.requests[0]?.details).toContain("(job-9) stop, a worker once its job is done");

    const started = await world({
      app: { marker: { stoppedAt: "2026-12-11T09:00:00Z", runId: "1-1" } },
    });
    await started.control("start");
    expect(started.handler.requests).toHaveLength(1);
    expect(started.handler.requests[0]?.details).not.toContain("on demand");
    expect(started.changes().length).toBeGreaterThan(0);
    expect(started.changes().join()).not.toContain("stop-all");
  });

  it("binds them to the approval, and leaves an app without them as it was", async () => {
    const hashOf = async (plan: DeployPlan) => {
      const w = await world({ plan });
      await w.control("stop");
      return w.handler.requests[0];
    };
    const plan = withCreatedCopies(splitStagingPlan(), { installed: true });
    const { scaling: _scaling, ...plain } = plan;
    const [without, web, both] = [
      await hashOf(plain),
      await hashOf(withCreatedCopies(plain, { worker: false, installed: true })),
      await hashOf(plan),
    ];
    expect(without?.details).not.toContain("on demand");
    expect(new Set([without, web, both].map((request) => request?.planHash)).size).toBe(3);
  });
});
