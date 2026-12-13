import { Redactor } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import {
  missingConsumerKeyRoutes,
  OVHCLOUD_VPS_ENDPOINT,
  OVHCLOUD_VPS_ENV,
  OvhcloudVpsClient,
  readOvhcloudVpsCredentials,
  ruleGrantsRoute,
  signOvhRequest,
} from "./client";

const CREDS = {
  applicationKey: "ovh-test-app-key-01",
  applicationSecret: "ovh-test-app-secret-02",
  consumerKey: "ovh-test-consumer-key-03",
};

const FULL_ENV: Record<string, string> = {
  [OVHCLOUD_VPS_ENV.endpoint]: OVHCLOUD_VPS_ENDPOINT,
  [OVHCLOUD_VPS_ENV.applicationKey]: CREDS.applicationKey,
  [OVHCLOUD_VPS_ENV.applicationSecret]: CREDS.applicationSecret,
  [OVHCLOUD_VPS_ENV.consumerKey]: CREDS.consumerKey,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("readOvhcloudVpsCredentials", () => {
  it("reports missing variables and registers present secrets with the redactor", () => {
    const redactor = new Redactor();
    const missing = readOvhcloudVpsCredentials(
      { [OVHCLOUD_VPS_ENV.endpoint]: OVHCLOUD_VPS_ENDPOINT },
      redactor,
    );
    expect("problem" in missing).toBe(true);
    if ("problem" in missing) {
      expect(missing.problem).toContain(OVHCLOUD_VPS_ENV.applicationKey);
      expect(missing.problem).toContain(OVHCLOUD_VPS_ENV.consumerKey);
    }

    const ok = readOvhcloudVpsCredentials(FULL_ENV, redactor);
    expect("credentials" in ok).toBe(true);
    expect(
      redactor.redact(`secret=${CREDS.applicationSecret} ck=${CREDS.consumerKey}`),
    ).not.toContain(CREDS.applicationSecret);
    expect(redactor.redact(`ck=${CREDS.consumerKey}`)).not.toContain(CREDS.consumerKey);
  });

  it("refuses endpoints other than ovh-eu", () => {
    const redactor = new Redactor();
    const bad = readOvhcloudVpsCredentials(
      { ...FULL_ENV, [OVHCLOUD_VPS_ENV.endpoint]: "ovh-us" },
      redactor,
    );
    expect("problem" in bad).toBe(true);
    if ("problem" in bad) expect(bad.problem).toContain("ovh-eu");
  });
});

describe("signOvhRequest and access rule matching", () => {
  it("produces deterministic $1$ SHA-1 signatures", () => {
    const sig = signOvhRequest({
      applicationSecret: CREDS.applicationSecret,
      consumerKey: CREDS.consumerKey,
      method: "GET",
      url: "https://eu.api.ovh.com/1.0/vps",
      body: "",
      timestamp: 1_700_000_000,
    });
    expect(sig).toMatch(/^\$1\$[0-9a-f]{40}$/);
  });

  it("matches OVH wildcard rules and reports missing order and /vps routes", () => {
    expect(
      ruleGrantsRoute(
        { method: "POST", path: "/order/cart*" },
        { method: "POST", path: "/order/cart", label: "POST /order/cart*" },
      ),
    ).toBe(true);
    expect(
      ruleGrantsRoute(
        { method: "GET", path: "/vps/*" },
        { method: "GET", path: "/vps", label: "GET /vps*" },
      ),
    ).toBe(true);

    expect(
      missingConsumerKeyRoutes([
        { method: "GET", path: "/me" },
        { method: "GET", path: "/me/payment/method" },
        { method: "GET", path: "/order/cart*" },
        { method: "POST", path: "/order/cart*" },
        { method: "GET", path: "/vps*" },
        { method: "POST", path: "/vps*" },
        { method: "PUT", path: "/vps*" },
        { method: "DELETE", path: "/vps*" },
      ]),
    ).toEqual([]);

    const missing = missingConsumerKeyRoutes([
      { method: "GET", path: "/me" },
      { method: "GET", path: "/vps*" },
    ]);
    expect(missing).toContain("GET /me/payment/method");
    expect(missing).toContain("POST /order/cart*");
    expect(missing).toContain("POST /vps*");
  });
});

describe("OvhcloudVpsClient", () => {
  it("refuses a consumer key missing required order or /vps routes before any plan", async () => {
    const client = new OvhcloudVpsClient({
      credentials: CREDS,
      redactor: new Redactor(),
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async (url) => {
        if (String(url).endsWith("/auth/currentCredential")) {
          return jsonResponse({
            status: "validated",
            rules: [{ method: "GET", path: "/me" }],
          });
        }
        return jsonResponse({}, 404);
      },
    });
    await expect(client.verifyAccessRules()).rejects.toThrow(/POST \/order\/cart\*/);
    await expect(client.verifyAccessRules()).rejects.toThrow(/GET \/vps\*/);
  });

  it("resolves Ubuntu 24.04 image_id from available VPS images", async () => {
    const client = new OvhcloudVpsClient({
      credentials: CREDS,
      redactor: new Redactor(),
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async (url) => {
        const u = String(url);
        if (u.endsWith("/1.0/vps")) return jsonResponse(["vps-001.vps.ovh.net"]);
        if (u.endsWith("/images/available")) return jsonResponse(["img-deb", "img-ub24"]);
        if (u.endsWith("/images/available/img-deb")) {
          return jsonResponse({ id: "img-deb", name: "Debian 12" });
        }
        if (u.endsWith("/images/available/img-ub24")) {
          return jsonResponse({ id: "img-ub24", name: "Ubuntu 24.04" });
        }
        return jsonResponse({}, 404);
      },
    });
    expect(await client.resolveImageId("Ubuntu 24.04")).toBe("img-ub24");
  });
});
