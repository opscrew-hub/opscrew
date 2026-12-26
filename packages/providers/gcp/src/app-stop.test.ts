import type { FetchLike, ManagedStoppedApp } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createGcpConnector } from "./connector";

const SERVICE =
  "https://run.googleapis.com/v2/projects/shop-project/locations/europe-west1/services/opscrew-shop-prod";

/** Cloud Run with the app's service, whose changes take one more question. */
function fakeRun(first?: Record<string, unknown>, failure?: string) {
  let scaling = first;
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const at = String(url);
    const answer = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      calls.push(`${at.replace(`${SERVICE}?`, "")} ${JSON.stringify(body.scaling)}`);
      scaling = { ...scaling, ...body.scaling };
      return answer({ name: "projects/1/locations/europe-west1/operations/one" });
    }
    if (at.includes("/operations/")) {
      return answer({ done: true, ...(failure ? { error: { message: failure } } : {}) });
    }
    expect(at).toBe(SERVICE);
    return scaling === undefined ? answer({}, 404) : answer({ scaling });
  };
  const connector = createGcpConnector({
    fetch,
    env: { GOOGLE_CLOUD_PROJECT: "shop-project", GOOGLE_OAUTH_ACCESS_TOKEN: "t" },
    redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
    sleep: async () => undefined,
  });
  const app = {
    region: "europe-west1",
    appName: "shop",
    environment: "prod",
    computeKind: "cloud-run",
  };
  const notes: ManagedStoppedApp[] = [];
  return {
    calls,
    notes,
    now: () => scaling,
    stop: (more: object = {}) =>
      connector.stopApp?.({ ...app, ...more, note: async (ran) => void notes.push(ran) }),
    start: (stopped: ManagedStoppedApp) => connector.startApp?.({ ...app, stopped }),
  };
}

describe("stopping an app on Cloud Run and starting it again (feature 104)", () => {
  it("sets no instances by hand, and puts the scaling back", async () => {
    const run = fakeRun({ minInstanceCount: 1 });
    await run.stop();
    expect(run.calls).toEqual([
      'updateMask=scaling.scalingMode,scaling.manualInstanceCount {"scalingMode":"MANUAL","manualInstanceCount":0}',
    ]);
    await run.stop();
    expect(run.calls).toHaveLength(1);
    expect(run.notes).toEqual([{ web: { minInstanceCount: 1 } }]);
    await run.start(run.notes[0] ?? {});
    expect(run.now()).toMatchObject({ scalingMode: "AUTOMATIC", minInstanceCount: 1 });
  });

  it("changes nothing without the service, or for the workers alone", async () => {
    const run = fakeRun();
    await run.stop();
    await run.stop({ keepWeb: true });
    await run.start({});
    expect([run.calls, run.notes]).toEqual([[], []]);
  });

  it("says what Cloud Run says", async () => {
    await expect(fakeRun({}, "quota").stop()).rejects.toThrow("didn't stop the app");
    await expect(fakeRun({}).stop({ computeKind: "none" })).rejects.toThrow(
      "only one on Cloud Run or Compute Engine",
    );
  });
});

/** Google Cloud with the app's service, worker pools, jobs and their schedules, or its server. */
function fakeProject(input: {
  copies?: number;
  timers?: string[];
  runs?: number;
  server?: string;
}) {
  let web: Record<string, unknown> = {};
  let copies = input.copies ?? 0;
  let labels: Record<string, string> = { "opscrew-single": "false" };
  const [one = "ENABLED", two = "PAUSED"] = input.timers ?? [];
  const timers: Record<string, string> = { report: one, tick: two };
  let runs = input.runs ?? 0;
  let server = input.server;
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const { pathname, host } = new URL(String(url));
    const answer = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
    const body = () => JSON.parse(String(init?.body));
    const done = { done: true };
    const post = init?.method === "POST";
    if (host.startsWith("compute.")) {
      if (server === undefined) return answer({}, 404);
      if (post) {
        const action = pathname.split("/").at(-1);
        calls.push(`server ${action}`);
        server = action === "stop" ? "STOPPING" : "STAGING";
        return answer({});
      }
      expect(pathname).toContain("/zones/europe-west1-a/instances/opscrew-shop-prod");
      const status = server;
      if (server === "STOPPING") server = "TERMINATED";
      if (server === "STAGING") server = "RUNNING";
      return answer({ status, metadata: { fingerprint: "f1" } });
    }
    const job = pathname.includes("report") ? "report" : "tick";
    if (host.startsWith("cloudscheduler.")) {
      if (!post) return answer({ state: timers[job], schedule: "0 0 * * *" });
      const action = pathname.split(":").at(-1);
      calls.push(`${job} ${action}`);
      timers[job] = action === "pause" ? "PAUSED" : "ENABLED";
      return answer({});
    }
    if (pathname.includes("/executions/")) {
      calls.push(`${job} cancel`);
      runs = 0;
      return answer({});
    }
    if (pathname.endsWith("/executions")) {
      const all = Array.from({ length: job === "report" ? runs : 0 }, (_, at) => ({
        name: `${pathname.slice("/v2/".length)}/run-${at}`,
      }));
      return answer({ executions: [...all, { name: "old", completionTime: "2026-12-26" }] });
    }
    if (pathname.includes("/workerPools/")) {
      if (init?.method !== "PATCH") {
        return answer({ labels, scaling: { manualInstanceCount: copies } });
      }
      labels = body().labels;
      copies = body().scaling.manualInstanceCount;
      expect(labels["opscrew-single"]).toBe("false");
      calls.push(`mailer ${copies}${labels["opscrew-stopped"] === "true" ? " held" : ""}`);
      return answer(done);
    }
    if (init?.method !== "PATCH") return answer({ scaling: web, latestCreatedRevision: "r1" });
    web = { ...web, ...body().scaling };
    calls.push(`web ${web.scalingMode}`);
    return answer(done);
  };
  const connector = createGcpConnector({
    fetch,
    env: { GOOGLE_CLOUD_PROJECT: "shop-project", GOOGLE_OAUTH_ACCESS_TOKEN: "t" },
    redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
    sleep: async () => undefined,
  });
  const app = {
    region: "europe-west1",
    appName: "shop",
    environment: "prod",
    computeKind: input.server === undefined ? "cloud-run" : "compute-engine",
    ...(input.server === undefined ? { workers: ["mailer"], jobs: ["report", "tick"] } : {}),
  };
  return { calls, connector, app };
}

describe("stopping the whole app on Google Cloud (feature 110)", () => {
  it("pauses the schedules first, cancels a run, and resumes them last", async () => {
    const { calls, connector, app } = fakeProject({ copies: 2, runs: 1 });
    const notes: ManagedStoppedApp[] = [];
    await connector.stopApp?.({ ...app, note: async (ran) => void notes.push(ran) });
    expect(calls).toEqual(["report pause", "web MANUAL", "mailer 0 held", "report cancel"]);
    // The job that somebody had paused isn't started by the way back.
    expect(notes).toEqual([
      { web: {}, workers: { mailer: { manualInstanceCount: 2 } }, jobs: { report: {} } },
    ]);
    const parts = await connector.appParts?.(app);
    expect(parts?.map(({ kind, name, state }) => `${kind} ${name} ${state}`)).toEqual([
      "web app off",
      "worker mailer off",
      "job report off",
      "job tick off",
    ]);
    calls.length = 0;
    await connector.startApp?.({ ...app, stopped: notes[0] ?? {} });
    expect(calls).toEqual(["mailer 2", "web AUTOMATIC", "report resume"]);
    calls.length = 0;
    // Without a note: as many as the plan has.
    await connector.startApp?.({ ...app, stopped: { workers: { mailer: { copies: 3 } } } });
    expect(calls).toEqual(["mailer 3"]);
  });

  it("holds a worker that no deploy filled yet, so that the first one doesn't start it", async () => {
    const { calls, connector, app } = fakeProject({ timers: ["PAUSED"] });
    const notes: ManagedStoppedApp[] = [];
    const stop = (keepWeb: boolean) =>
      connector.stopApp?.({ ...app, keepWeb, note: async (ran) => void notes.push(ran) });
    await stop(true);
    await stop(true);
    expect(calls).toEqual(["mailer 0 held"]);
    expect(notes).toEqual([{ workers: { mailer: {} } }]);
    await connector.startApp?.({ ...app, stopped: { workers: { mailer: { copies: 2 } } } });
    expect(calls.at(-1)).toBe("mailer 2");
  });

  it("says that a run is still under way after a stop that was cut off", async () => {
    const { calls, connector, app } = fakeProject({ timers: ["PAUSED"], runs: 1 });
    const left = async () => (await connector.appParts?.(app))?.map((part) => part.left);
    const none = undefined;
    expect(await left()).toEqual([none, none, "a run of it is still under way", none]);
    expect(calls).toEqual([]);
    await connector.stopApp?.({ ...app, note: async () => undefined });
    expect(await left()).toEqual([none, none, none, none]);
  });

  it("counts a schedule as on unless Google Cloud says that it is off", async () => {
    const { calls, connector, app } = fakeProject({ timers: ["UPDATE_FAILED", "DISABLED"] });
    const states = async () => (await connector.appParts?.(app))?.slice(2).map((one) => one.state);
    expect(await states()).toEqual(["on", "off"]);
    await connector.stopApp?.({ ...app, note: async () => undefined });
    expect(calls).toEqual(["report pause", "web MANUAL"]);
  });

  it("stops the server of an app on Compute Engine, and starts it", async () => {
    const { calls, connector, app } = fakeProject({ server: "RUNNING" });
    const note = async () => undefined;
    expect(await connector.appParts?.(app)).toEqual([
      { kind: "web", name: "app", state: "on", detail: "f1" },
    ]);
    await connector.stopApp?.({ ...app, note });
    await connector.stopApp?.({ ...app, note });
    expect(await connector.appParts?.(app)).toMatchObject([{ state: "off" }]);
    await connector.startApp?.({ ...app, stopped: { web: {} } });
    await connector.startApp?.({ ...app, stopped: { web: {} } });
    expect(calls).toEqual(["server stop", "server start"]);
  });

  it("never takes a refusal for a stop", async () => {
    const connector = createGcpConnector({
      fetch: async () => new Response("no", { status: 503 }),
      env: { GOOGLE_CLOUD_PROJECT: "shop-project", GOOGLE_OAUTH_ACCESS_TOKEN: "t" },
      redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
      sleep: async () => undefined,
    });
    const { app } = fakeProject({});
    await expect(connector.appParts?.(app)).rejects.toThrow("HTTP 503");
  });
});
