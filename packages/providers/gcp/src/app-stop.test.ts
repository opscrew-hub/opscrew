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
    await expect(fakeRun({}).stop({ computeKind: "compute-engine" })).rejects.toThrow(
      "only one on Cloud Run",
    );
  });
});
