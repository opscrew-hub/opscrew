import { describe, expect, it } from "vitest";
import { OVHCLOUD_VPS_ENDPOINT, OVHCLOUD_VPS_ENV, OVHCLOUD_VPS_IMAGE_ID_ENV } from "./client";
import { ovhcloudVpsConnector } from "./connector";

const ENV: Record<string, string> = {
  [OVHCLOUD_VPS_ENV.endpoint]: OVHCLOUD_VPS_ENDPOINT,
  [OVHCLOUD_VPS_ENV.applicationKey]: "ovh-test-app-key-01",
  [OVHCLOUD_VPS_ENV.applicationSecret]: "ovh-test-app-secret-02",
  [OVHCLOUD_VPS_ENV.consumerKey]: "ovh-test-consumer-key-03",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ovhcloudVpsConnector", () => {
  it("reports unconfigured without calling fetch when credentials are missing", async () => {
    let called = false;
    const connector = ovhcloudVpsConnector({
      env: {},
      fetch: async () => {
        called = true;
        return jsonResponse({});
      },
    });
    expect(connector.configured).toBe(false);
    const check = await connector.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(called).toBe(false);
  });

  it("verifies consumer key routes and rejects missing order or /vps routes", async () => {
    const bad = ovhcloudVpsConnector({
      env: ENV,
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async () =>
        jsonResponse({
          status: "validated",
          rules: [{ method: "GET", path: "/me" }],
        }),
    });
    const badCheck = await bad.verifyCredentials();
    expect(badCheck.ok).toBe(false);
    expect(badCheck.message).toContain("POST /order/cart*");
    expect(badCheck.message).toContain("GET /vps*");

    const good = ovhcloudVpsConnector({
      env: ENV,
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async () =>
        jsonResponse({
          status: "validated",
          rules: [
            { method: "GET", path: "/*" },
            { method: "POST", path: "/*" },
            { method: "PUT", path: "/*" },
            { method: "DELETE", path: "/*" },
          ],
        }),
    });
    expect((await good.verifyCredentials()).ok).toBe(true);
  });

  it("resolves image_id from API or OPSCREW_OVHCLOUDVPS_IMAGE_ID override", async () => {
    const withOverride = ovhcloudVpsConnector({
      env: { ...ENV, [OVHCLOUD_VPS_IMAGE_ID_ENV]: "uuid-override-2404" },
    });
    expect(await withOverride.resolveImageId("Ubuntu 24.04", "DE")).toBe("uuid-override-2404");

    const fromApi = ovhcloudVpsConnector({
      env: ENV,
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async (url) => {
        const u = String(url);
        if (u.endsWith("/1.0/vps")) return jsonResponse(["vps-001.vps.ovh.net"]);
        if (u.endsWith("/images/available")) return jsonResponse(["img-ub24"]);
        if (u.endsWith("/images/available/img-ub24")) {
          return jsonResponse({ id: "img-ub24", name: "Ubuntu 24.04" });
        }
        return jsonResponse({}, 404);
      },
    });
    expect(await fromApi.resolveImageId("Ubuntu 24.04", "DE")).toBe("img-ub24");
  });
});
