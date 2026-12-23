import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  missingConsumerKeyRoutes,
  OVHCLOUD_VPS_ENDPOINT,
  OVHCLOUD_VPS_ENV,
  OvhcloudVpsClient,
  REQUIRED_CONSUMER_KEY_ROUTES,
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

const FULL_RULES = REQUIRED_CONSUMER_KEY_ROUTES.map(({ method, path }) => ({ method, path }));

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

  it("refuses when OVH_CLIENT_ID, OVH_CLIENT_SECRET, or OVH_ACCESS_TOKEN is also set (Finding 10)", () => {
    for (const conflict of ["OVH_CLIENT_ID", "OVH_CLIENT_SECRET", "OVH_ACCESS_TOKEN"] as const) {
      const redactor = new Redactor();
      const bad = readOvhcloudVpsCredentials(
        { ...FULL_ENV, [conflict]: "public-cloud-token-secret" },
        redactor,
      );
      expect("problem" in bad).toBe(true);
      if ("problem" in bad) {
        expect(bad.problem).toContain(conflict);
        expect(bad.problem).toContain("Unset");
      }
      expect(redactor.redact("val=public-cloud-token-secret")).not.toContain(
        "public-cloud-token-secret",
      );
    }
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

  it("matches OVH wildcard rules and refuses a key missing each required route (Findings 4 & 5)", () => {
    expect(
      ruleGrantsRoute(
        { method: "POST", path: "/order/cart*" },
        { method: "POST", path: "/order/cart", label: "POST /order/cart" },
      ),
    ).toBe(true);
    expect(
      ruleGrantsRoute(
        { method: "POST", path: "/order/cart/*" },
        { method: "POST", path: "/order/cart", label: "POST /order/cart" },
      ),
    ).toBe(false);
    expect(
      ruleGrantsRoute(
        { method: "POST", path: "/me/order/*" },
        { method: "POST", path: "/me/order/*/pay", label: "POST /me/order/*/pay" },
      ),
    ).toBe(true);
    expect(missingConsumerKeyRoutes(FULL_RULES)).toEqual([]);

    for (const route of REQUIRED_CONSUMER_KEY_ROUTES) {
      const without = FULL_RULES.filter(
        (rule) => !(rule.method === route.method && rule.path === route.path),
      );
      expect(missingConsumerKeyRoutes(without)).toContain(route.label);
    }
  });
});

describe("OvhcloudVpsClient", () => {
  it("refuses a consumer key missing any required order, email-history, or /vps/* route before any plan (Findings 4 & 5)", async () => {
    for (const route of REQUIRED_CONSUMER_KEY_ROUTES) {
      const without = FULL_RULES.filter(
        (rule) => !(rule.method === route.method && rule.path === route.path),
      );
      const client = new OvhcloudVpsClient({
        credentials: CREDS,
        redactor: new Redactor(),
        now: () => new Date("2026-12-12T00:00:00Z"),
        fetch: async (url) => {
          if (String(url).endsWith("/auth/currentCredential")) {
            return jsonResponse({ status: "validated", rules: without });
          }
          return jsonResponse({}, 404);
        },
      });
      await expect(client.verifyAccessRules()).rejects.toThrow(route.label);
    }
  });

  it("resolves Ubuntu 24.04 image_id from /vps/{serviceName}/images/available, preferring exact match over prefix and skipping only 404 (Finding 8, L3)", async () => {
    const client = new OvhcloudVpsClient({
      credentials: CREDS,
      redactor: new Redactor(),
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async (url) => {
        const u = String(url);
        if (u.endsWith("/vps/vps-001.vps.ovh.net/images/available")) {
          return jsonResponse(["img-gone", "img-docker", "img-deb", "img-ub24"]);
        }
        if (u.endsWith("/images/available/img-gone")) {
          return jsonResponse({ message: "Not found" }, 404);
        }
        if (u.endsWith("/images/available/img-docker")) {
          return jsonResponse({ id: "img-docker", name: "Ubuntu 24.04 - Docker" });
        }
        if (u.endsWith("/images/available/img-deb")) {
          return jsonResponse({ id: "img-deb", name: "Debian 12" });
        }
        if (u.endsWith("/images/available/img-ub24")) {
          return jsonResponse({ id: "img-ub24", name: "Ubuntu 24.04" });
        }
        return jsonResponse({}, 404);
      },
    });
    expect(await client.resolveImageId("vps-001.vps.ovh.net", "Ubuntu 24.04")).toBe("img-ub24");

    // Prefix fallback works when no exact match exists.
    const prefixOnly = new OvhcloudVpsClient({
      credentials: CREDS,
      redactor: new Redactor(),
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async (url) => {
        const u = String(url);
        if (u.endsWith("/vps/vps-002.vps.ovh.net/images/available")) {
          return jsonResponse(["img-lts"]);
        }
        if (u.endsWith("/images/available/img-lts")) {
          return jsonResponse({ id: "img-lts", name: "Ubuntu 24.04 LTS" });
        }
        return jsonResponse({}, 404);
      },
    });
    expect(await prefixOnly.resolveImageId("vps-002.vps.ovh.net", "Ubuntu 24.04")).toBe("img-lts");

    // 403 and 429 must propagate instead of being swallowed into "no image".
    for (const status of [403, 429]) {
      const failing = new OvhcloudVpsClient({
        credentials: CREDS,
        redactor: new Redactor(),
        now: () => new Date("2026-12-12T00:00:00Z"),
        fetch: async () => jsonResponse({ message: "denied" }, status),
      });
      await expect(failing.resolveImageId("vps-001.vps.ovh.net", "Ubuntu 24.04")).rejects.toThrow(
        new RegExp(`HTTP ${status}`),
      );
    }
  });
});

describe("OvhcloudVpsClient: a secret at the cut of an error text", () => {
  it("is masked before the text is shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(287)} ${secret} end`;
    const client = new OvhcloudVpsClient({
      credentials: CREDS,
      redactor: new Redactor(),
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async () => new Response(text, { status: 400 }),
    });
    const error = await client.verifyAccessRules().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });
});
