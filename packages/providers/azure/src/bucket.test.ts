/** The app's storage account as a whole: a status, and its deletion (feature 109). */
import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAzureConnector } from "./index";

const CONTRIBUTOR = "ba92f5b4-2d11-453d-a403-e96b0029c9fe";
const TAGS = { managed_by: "opscrew", app: "shop", environment: "prod" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

/** A subscription with the app's group and storage account; `answers` comes before its own. */
function subscription(
  o: {
    exists?: boolean;
    tags?: Record<string, string>;
    /** What else the group has. */
    others?: number;
    answers?: (method: string, path: string) => Response | undefined;
  } = {},
) {
  const calls: { method: string; path: string }[] = [];
  const there = { account: o.exists ?? true, group: true };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET");
    const path = url.pathname;
    calls.push({ method, path });
    const said = o.answers?.(method, path);
    if (said !== undefined) return said;
    if (path.endsWith("/metrics")) {
      const average = url.search.includes("BlobCount") ? 12 : 4096;
      return json({ value: [{ timeseries: [{ data: [{ average: 1 }, { average }, {}] }] }] });
    }
    if (path.endsWith("/roleAssignments")) {
      const roleDefinitionId = `/x/roleDefinitions/${CONTRIBUTOR}`;
      return json({ value: [{ properties: { roleDefinitionId } }] });
    }
    if (path.includes("/storageAccounts/")) {
      if (!there.account) return json({}, 404);
      if (method === "DELETE") there.account = false;
      return json({ location: "westeurope", properties: { publicNetworkAccess: "Disabled" } });
    }
    if (path.endsWith("/resources")) {
      return json({ value: Array.from({ length: o.others ?? 0 }, () => ({})) });
    }
    if (method === "DELETE") there.group = false;
    return json({ tags: o.tags ?? TAGS });
  };
  const connector = createAzureConnector({
    fetch,
    env: { AZURE_SUBSCRIPTION_ID: "sub-123", AZURE_ACCESS_TOKEN: "token" },
    redactor: { addLiteral() {}, redact: (text) => text, redactDeep: (value) => value },
    sleep: async () => {},
  });
  const app = { region: "westeurope", appName: "shop", environment: "prod" };
  return {
    there,
    calls,
    look: (more = {}) => connector.bucket?.({ ...app, target: {}, ...more }),
    empty: (remove: boolean) => connector.emptyBucket?.({ ...app, name: "stshop", remove }),
  };
}

describe("109 the app's storage account on Azure", () => {
  it("is shown with its marks, the app's right to it and what it holds, from reads", async () => {
    const { look, calls } = subscription();
    expect(await look({ access: { identity: "principal-1" } })).toEqual({
      name: expect.stringMatching(/^[a-z0-9]{3,24}$/),
      whose: "app",
      region: "westeurope",
      private: true,
      reachable: true,
      bytes: 4096,
      files: 12,
    });
    expect(calls.every(({ method }) => method === "GET")).toBe(true);
  });

  it("isn't the app's without its group's tags, closed to some, and nothing without one", async () => {
    expect(await subscription({ tags: {} }).look()).toMatchObject({ whose: "unmarked" });
    expect(await subscription({ tags: { ...TAGS, app: "blog" } }).look()).toMatchObject({
      whose: "other",
      region: "westeurope",
    });
    const closed = subscription({ answers: () => json({}, 403) });
    expect(await closed.look()).toMatchObject({ whose: "closed" });
    expect(await subscription({ exists: false }).look()).toBeUndefined();
  });

  it("goes with its resource group, which stays with anything else in it", async () => {
    const alone = subscription();
    await alone.empty(true);
    expect(alone.there).toEqual({ account: false, group: false });
    const shared = subscription({ others: 1 });
    await shared.empty(true);
    expect(shared.there).toEqual({ account: false, group: true });
    const again = subscription({ exists: false });
    await again.empty(true);
    expect(again.there.group).toBe(false);
  });

  it("changes nothing for a plan that deletes it itself", async () => {
    const { empty, calls } = subscription();
    await empty(false);
    expect(calls).toEqual([]);
  });
});
