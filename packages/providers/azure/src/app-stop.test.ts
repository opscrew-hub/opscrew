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
    expect(azure.notes).toEqual([{ web: { state: "Running" } }]);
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
    await expect(fakeAzure("Running").stop({ computeKind: "vm-compose" })).rejects.toThrow(
      "only one on Container Apps or App Service",
    );
  });
});
