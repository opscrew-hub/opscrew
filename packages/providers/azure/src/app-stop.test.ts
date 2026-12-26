import type { FetchLike, ManagedStoppedApp } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAzureConnector } from "./connector";

const APP =
  "https://management.azure.com/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.App/containerApps/opscrew-shop-prod";
const SITE =
  "https://management.azure.com/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.Web/sites/opscrew-shop-prod-";
const RESULT = "https://management.azure.com/subscriptions/sub-1/operationResults/one";

/** Azure with the app's Container App, or its web app on App Service, which takes `slow` more questions to stop. */
function fakeAzure(first: string | undefined, { slow = 1, refuse = false, service = false } = {}) {
  let status = first;
  let left = 0;
  const calls: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const at = `${url.origin}${url.pathname}`;
    const answer = (code: number, json: unknown = {}, headers = {}) =>
      new Response(JSON.stringify(json), { status: code, headers });
    if (at === RESULT) return answer(200);
    expect(at.startsWith(service ? SITE : APP)).toBe(true);
    expect(url.searchParams.get("api-version")).toBe(service ? "2023-12-01" : "2025-01-01");
    if (init?.method === "POST") {
      const action = at.split("/").at(-1) ?? "";
      calls.push(action);
      if (refuse) return answer(403, { error: { message: "not allowed" } });
      status = action === "stop" ? "Stopped" : "Running";
      left = slow;
      return service ? answer(200) : answer(202, {}, { location: RESULT });
    }
    if (status === undefined) return answer(404);
    left -= 1;
    return answer(200, {
      properties: { [service ? "state" : "runningStatus"]: left >= 0 ? "Progressing" : status },
    });
  };
  const connector = createAzureConnector({
    fetch,
    env: { AZURE_SUBSCRIPTION_ID: "sub-1", AZURE_ACCESS_TOKEN: "t" },
    redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
    sleep: async () => undefined,
  });
  const app = {
    region: "westeurope",
    appName: "shop",
    environment: "prod",
    computeKind: service ? "app-service" : "container-apps",
  };
  const notes: ManagedStoppedApp[] = [];
  return {
    calls,
    notes,
    stop: (more: object = {}) =>
      connector.stopApp?.({ ...app, ...more, note: async (ran) => void notes.push(ran) }),
    start: (stopped: ManagedStoppedApp) => connector.startApp?.({ ...app, stopped }),
  };
}

describe("stopping an app on Azure and starting it again (feature 104)", () => {
  it("waits until it is stopped, once, and starts it again", async () => {
    const azure = fakeAzure("Running");
    await azure.stop();
    await azure.stop();
    expect(azure.calls).toEqual(["stop"]);
    expect(azure.notes).toEqual([{ web: { runningStatus: "Running" } }]);
    await azure.start(azure.notes[0] ?? {});
    expect(azure.calls).toEqual(["stop", "start"]);
  });

  it("does the same with a web app on App Service", async () => {
    const azure = fakeAzure("Running", { service: true });
    await azure.stop();
    await azure.stop();
    expect(azure.notes).toEqual([{ web: { runningStatus: "Running" } }]);
    await azure.start(azure.notes[0] ?? {});
    expect(azure.calls).toEqual(["stop", "start"]);
  });

  it("changes nothing without the app, or for the workers alone", async () => {
    const azure = fakeAzure(undefined);
    await azure.stop();
    await azure.stop({ keepWeb: true });
    await azure.start({});
    expect([azure.calls, azure.notes]).toEqual([[], []]);
  });

  it("says that it isn't stopped", async () => {
    await expect(fakeAzure("Running", { slow: 1000 }).stop()).rejects.toThrow("still Progressing");
    await expect(fakeAzure("Running", { refuse: true }).stop()).rejects.toThrow(
      "Azure didn't stop the app",
    );
    await expect(fakeAzure("Running").stop({ computeKind: "none" })).rejects.toThrow(
      "can't stop or start an app on none",
    );
  });
});

const GROUP =
  "https://management.azure.com/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod/providers/";

/** Azure with `states` by a resource's name, and `runs` of its jobs that are under way. */
function fakeResources(
  computeKind: string,
  states: Record<string, string>,
  runs: Record<string, number> = {},
) {
  const calls: string[] = [];
  const after: Record<string, string> = {
    stop: "Stopped",
    start: "Running",
    suspend: "Suspended",
    resume: "Ready",
    deallocate: "PowerState/deallocated",
  };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const [, name = "", action = ""] =
      /^[^/]+\/[^/]+\/([^/]+)\/?(.*)$/.exec(`${url.origin}${url.pathname}`.slice(GROUP.length)) ??
      [];
    const answer = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
    const known = Object.keys(states).find((one) => name === one || name.startsWith(one));
    if (known === undefined) return answer({}, 404);
    const job = name.startsWith("job-");
    if (job) expect(url.searchParams.get("api-version")).toBe("2026-07-01");
    if (init?.method === "POST") {
      calls.push(`${known} ${action}`);
      if (job && action === "stop") runs[known] = 0;
      else {
        const vm = computeKind === "vm-compose" && action === "start";
        states[known] = vm ? "PowerState/running" : (after[action] ?? "");
      }
      return answer({});
    }
    if (action === "executions") {
      const value = Array.from({ length: runs[known] ?? 0 }, () => ({
        properties: { status: "Running" },
      }));
      return answer({ value: [...value, { properties: { status: "Failed" } }] });
    }
    if (action === "instanceView") {
      return answer({
        statuses: [{ code: "ProvisioningState/succeeded" }, { code: states[known] }],
      });
    }
    const state = states[known];
    return answer({
      properties: { runningStatus: state, runningState: state, state, latestRevisionName: "r1" },
    });
  };
  const connector = createAzureConnector({
    fetch,
    env: { AZURE_SUBSCRIPTION_ID: "sub-1", AZURE_ACCESS_TOKEN: "t" },
    redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
    sleep: async () => undefined,
  });
  const app = { region: "westeurope", appName: "shop", environment: "prod", computeKind };
  return { calls, connector, app };
}

describe("stopping the whole app on Azure (feature 110)", () => {
  const beside = { workers: ["mailer"], jobs: ["report", "tick"] };

  it("suspends the jobs first, ends their runs, and resumes them last", async () => {
    const { calls, connector, app } = fakeResources(
      "container-apps",
      {
        "opscrew-shop-prod": "Running",
        "worker-mailer": "Running",
        "job-report": "Ready",
        "job-tick": "Suspended",
      },
      { "job-report": 1 },
    );
    const all = { ...app, ...beside };
    const notes: ManagedStoppedApp[] = [];
    await connector.stopApp?.({ ...all, note: async (ran) => void notes.push(ran) });
    expect(calls).toEqual([
      "job-report suspend",
      "opscrew-shop-prod stop",
      "worker-mailer stop",
      "job-report stop",
    ]);
    // The job that somebody had suspended isn't started by the way back.
    expect(notes).toEqual([
      { web: { runningStatus: "Running" }, workers: { mailer: {} }, jobs: { report: {} } },
    ]);
    const parts = await connector.appParts?.(all);
    expect(parts?.map(({ kind, name, state }) => `${kind} ${name} ${state}`)).toEqual([
      "web app off",
      "worker mailer off",
      "job report off",
      "job tick off",
    ]);
    calls.length = 0;
    await connector.startApp?.({ ...all, stopped: notes[0] ?? {} });
    expect(calls).toEqual(["opscrew-shop-prod start", "worker-mailer start", "job-report resume"]);
  });

  it("says that a run is still under way after a stop that was cut off", async () => {
    const { calls, connector, app } = fakeResources(
      "container-apps",
      { "opscrew-shop-prod": "Stopped", "job-report": "Suspended", "job-tick": "Ready" },
      { "job-report": 1, "job-tick": 1 },
    );
    const all = { ...app, jobs: ["report", "tick"] };
    const left = async () => (await connector.appParts?.(all))?.map((part) => part.left);
    expect(await left()).toEqual([undefined, "a run of it is still under way", undefined]);
    expect(calls).toEqual([]);
    await connector.stopApp?.({ ...all, note: async () => undefined });
    expect(await left()).toEqual([undefined, undefined, undefined]);
  });

  it("counts a server that was shut down from inside as off, and still gives it back", async () => {
    const name = "opscrew-shop-prod";
    const states = { [name]: "PowerState/stopped" };
    const { calls, connector, app } = fakeResources("vm-compose", states);
    expect(await connector.appParts?.(app)).toMatchObject([
      { kind: "web", state: "off", left: expect.stringContaining("Azure bills") },
    ]);
    await connector.startApp?.({ ...app, stopped: { web: {} } });
    states[name] = "PowerState/stopped";
    await connector.stopApp?.({ ...app, note: async () => undefined });
    expect(calls).toEqual([`${name} start`, `${name} deallocate`]);
    const [part] = (await connector.appParts?.(app)) ?? [];
    expect(part).toMatchObject({ state: "off" });
    expect(part?.left).toBeUndefined();
  });

  it.each([
    ["app-service", "Running", ["stop", "start"]],
    ["vm-compose", "PowerState/running", ["deallocate", "start"]],
  ])("stops and starts an app on %s in one", async (computeKind, state, actions) => {
    const name = computeKind === "app-service" ? "" : "opscrew-shop-prod";
    const { calls, connector, app } = fakeResources(computeKind, { [name]: state });
    const note = async () => undefined;
    await connector.stopApp?.({ ...app, note });
    expect(await connector.appParts?.(app)).toMatchObject([{ kind: "web", state: "off" }]);
    await connector.stopApp?.({ ...app, note });
    await connector.startApp?.({ ...app, stopped: { web: {} } });
    expect(calls).toEqual(actions.map((action) => `${name} ${action}`));
  });

  it("says what isn't there, and never takes a refusal for a stop", async () => {
    const { connector, app } = fakeResources("container-apps", { "opscrew-shop-prod": "Running" });
    expect(await connector.appParts?.({ ...app, ...beside })).toMatchObject([
      { state: "on", detail: "r1" },
      { state: "missing" },
      { state: "missing" },
      { state: "missing" },
    ]);
    const silent = createAzureConnector({
      fetch: async () => new Response("no", { status: 503 }),
      env: { AZURE_SUBSCRIPTION_ID: "sub-1", AZURE_ACCESS_TOKEN: "t" },
      redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
      sleep: async () => undefined,
    });
    await expect(silent.appParts?.(app)).rejects.toThrow("Azure didn't show the app (HTTP 503)");
  });
});
