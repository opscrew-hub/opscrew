import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { SCALEWAY_CREDENTIALS, scalewayConnector } from "./connector";

describe("scalewayConnector", () => {
  it("requests both InstancesFullAccess and BlockStorageFullAccess scopes", () => {
    expect(SCALEWAY_CREDENTIALS.scopes).toEqual(["InstancesFullAccess", "BlockStorageFullAccess"]);
  });
  it("reports missing Scaleway credentials cleanly while keeping static fallback available", async () => {
    const connector = scalewayConnector({
      env: { SCW_ACCESS_KEY: fakeToken("SCW{{upper:17}}", "partial") },
    });
    expect(connector.id).toBe("scaleway");
    expect(connector.configured).toBe(false);
    expect(connector.servers).toBeUndefined();
    const check = await connector.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("SCW_SECRET_KEY");
    expect(check.message).toContain("SCW_DEFAULT_PROJECT_ID");
  });

  it("verifies Instances and Security Groups access in the configured project without requiring IAM permissions", async () => {
    const requests: string[] = [];
    const projectId = fakeToken(
      "{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}",
      "connector-project",
    );
    const secretKey = fakeToken(
      "{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}",
      "connector-secret",
    );

    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      requests.push(`${url.pathname}${url.search}`);
      expect(new Headers(init?.headers).get("X-Auth-Token")).toBe(secretKey);

      if (url.pathname === "/instance/v1/zones/fr-par-1/servers") {
        return new Response(JSON.stringify({ servers: [], total_count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/instance/v1/zones/fr-par-1/security_groups") {
        return new Response(JSON.stringify({ security_groups: [], total_count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
    };

    const connector = scalewayConnector({
      env: {
        SCW_ACCESS_KEY: fakeToken("SCW{{upper:17}}", "connector"),
        SCW_SECRET_KEY: secretKey,
        SCW_DEFAULT_PROJECT_ID: projectId,
      },
      fetch: fetchStub,
    });
    expect(connector.configured).toBe(true);
    expect(connector.servers).toBeDefined();

    const check = await connector.verifyCredentials();
    expect(check).toEqual({
      ok: true,
      identity: `project ${projectId}`,
      message: `Authenticated with Scaleway for project ${projectId}.`,
    });
    expect(requests).toEqual([
      `/instance/v1/zones/fr-par-1/servers?project=${projectId}&per_page=1`,
      `/instance/v1/zones/fr-par-1/security_groups?project=${projectId}&per_page=1`,
    ]);
  });
});
