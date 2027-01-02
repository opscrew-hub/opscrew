import { describe, expect, it } from "vitest";
import { LINODE_CREDENTIALS, linodeConnector } from "./connector";

describe("linodeConnector", () => {
  it("requests linodes, firewall, images, volumes, nodebalancers, and account scopes", () => {
    expect(LINODE_CREDENTIALS.scopes).toEqual([
      "linodes:read_write",
      "firewall:read_write",
      "images:read_write",
      "volumes:read_write",
      "nodebalancers:read_write",
      "account:read_only",
    ]);
  });
  it("reports missing LINODE_TOKEN cleanly while keeping static fallback available", async () => {
    const connector = linodeConnector({ env: {} });
    expect(connector.id).toBe("linode");
    expect(connector.servers).toBeUndefined();
    const check = await connector.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("LINODE_TOKEN");
  });

  it("verifies profile, instances, and /networking/firewalls with valid page_size >= 25", async () => {
    const requests: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = new URL(String(input));
      requests.push(`${url.pathname}${url.search}`);

      if (url.pathname === "/v4/firewalls") {
        return new Response(JSON.stringify({ errors: [{ reason: "Not found" }] }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/v4/profile") {
        return new Response(JSON.stringify({ username: "ops-user", email: "ops@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/v4/linode/instances" || url.pathname === "/v4/networking/firewalls") {
        const pageSize = Number(url.searchParams.get("page_size"));
        if (!Number.isInteger(pageSize) || pageSize < 25 || pageSize > 500) {
          return new Response(
            JSON.stringify({
              errors: [{ field: "page_size", reason: "Must be between 25 and 500" }],
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: [], page: 1, pages: 1, results: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ errors: [{ reason: "Not found" }] }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    };

    const connector = linodeConnector({
      env: { LINODE_TOKEN: "synthetic-linode-connector-token" },
      fetch: fetchStub,
    });
    expect(connector.servers).toBeDefined();
    const check = await connector.verifyCredentials();
    expect(check).toEqual({
      ok: true,
      identity: "ops-user",
      message: "Authenticated with Akamai Cloud (Linode) as ops-user.",
    });
    expect(requests).toEqual([
      "/v4/profile",
      "/v4/linode/instances?page_size=25",
      "/v4/networking/firewalls?page_size=25",
    ]);
  });
});
