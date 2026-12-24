import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret, fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { readScalewayCredentials, SCALEWAY_API_URL, ScalewayClient } from "./client";

const TEST_CREDS = {
  accessKey: fakeToken("SCW{{upper:17}}", "client"),
  secretKey: fakeToken("{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}", "client-secret"),
  projectId: fakeToken("{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}", "client-project"),
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ScalewayClient", () => {
  it("reads required credentials, paginates /servers, and retries safe GET reads on transient errors", async () => {
    expect(
      readScalewayCredentials({
        SCW_ACCESS_KEY: `  ${TEST_CREDS.accessKey} `,
        SCW_SECRET_KEY: TEST_CREDS.secretKey,
        SCW_DEFAULT_PROJECT_ID: TEST_CREDS.projectId,
      }),
    ).toEqual(TEST_CREDS);
    expect(readScalewayCredentials({ SCW_SECRET_KEY: TEST_CREDS.secretKey })).toBeUndefined();

    let attempts = 0;
    const seenUrls: string[] = [];
    const fetchStub: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      expect(new Headers(init?.headers).get("X-Auth-Token")).toBe(TEST_CREDS.secretKey);
      const parsed = new URL(url);
      if (parsed.searchParams.get("page") === "1") {
        attempts += 1;
        if (attempts === 1) throw new Error("socket hang up");
        if (attempts === 2) return json({ message: "Rate limited" }, 429);
        return json({
          servers: Array.from({ length: 100 }, (_, i) => ({
            id: `srv-${i}`,
            name: `shop-${i}`,
            state: "running",
          })),
          total_count: 101,
        });
      }
      return json({
        servers: [{ id: "srv-100", name: "shop-100", state: "running" }],
        total_count: 101,
      });
    };

    const client = new ScalewayClient({
      credentials: TEST_CREDS,
      fetch: fetchStub,
      sleep: async () => {},
    });
    const servers = await client.listServers("fr-par-1");
    expect(servers).toHaveLength(101);
    expect(seenUrls[0]).toContain(`${SCALEWAY_API_URL}/instance/v1/zones/fr-par-1/servers?`);
    expect(seenUrls.filter((u) => new URL(u).searchParams.get("page") === "1")).toHaveLength(3);
    expect(seenUrls.filter((u) => new URL(u).searchParams.get("page") === "2")).toHaveLength(1);
  });

  it("never retries mutating POST/PATCH requests after a lost response or HTTP 5xx (unknown outcome)", async () => {
    let snapNetCalls = 0;
    const snapNetClient = new ScalewayClient({
      credentials: TEST_CREDS,
      fetch: async () => {
        snapNetCalls += 1;
        throw new Error("connection reset after write");
      },
      sleep: async () => {},
    });
    const netErr = await snapNetClient
      .createSnapshot("fr-par-1", {
        name: "opscrew-shop",
        volume_id: "vol-1",
        volume_type: "l_ssd",
      })
      .catch((e: unknown) => e);
    expect(netErr).toBeInstanceOf(OpsCrewError);
    expect((netErr as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((netErr as OpsCrewError).message).toContain("outcome on Scaleway is unknown");
    expect(snapNetCalls).toBe(1);

    let snap504Calls = 0;
    const snap504Client = new ScalewayClient({
      credentials: TEST_CREDS,
      fetch: async () => {
        snap504Calls += 1;
        return json({ message: "Gateway Timeout" }, 504);
      },
      sleep: async () => {},
    });
    const httpErr = await snap504Client
      .createSnapshot("fr-par-1", {
        name: "opscrew-shop",
        volume_id: "vol-1",
        volume_type: "l_ssd",
      })
      .catch((e: unknown) => e);
    expect(httpErr).toBeInstanceOf(OpsCrewError);
    expect((httpErr as OpsCrewError).message).toContain("outcome on Scaleway is unknown");
    expect(snap504Calls).toBe(1);

    let actionCalls = 0;
    const actionClient = new ScalewayClient({
      credentials: TEST_CREDS,
      fetch: async () => {
        actionCalls += 1;
        return json({ message: "Service Unavailable" }, 503);
      },
      sleep: async () => {},
    });
    const actionErr = await actionClient
      .serverAction("fr-par-1", "srv-1", "poweroff")
      .catch((e: unknown) => e);
    expect(actionErr).toBeInstanceOf(OpsCrewError);
    expect((actionErr as OpsCrewError).message).toContain("outcome on Scaleway is unknown");
    expect(actionCalls).toBe(1);
  });

  it("reads every page of the server types and of what is available", async () => {
    // Scaleway has over a hundred types, and shows 50 of them unless more are asked for.
    const names = Array.from({ length: 124 }, (_, i) => `TYPE-${i}`);
    const pages: string[] = [];
    const client = new ScalewayClient({
      fetch: async (input) => {
        const url = new URL(String(input));
        const { searchParams: query } = url;
        pages.push(`${url.pathname.split("/").at(-1)} ${query.get("page")}`);
        const size = Number(query.get("per_page"));
        const from = (Number(query.get("page")) - 1) * size;
        const servers = Object.fromEntries(
          names
            .slice(from, from + size)
            .map((name) => [name, { arch: "x86_64", ncpus: 2, ram: 1, availability: "available" }]),
        );
        return new Response(JSON.stringify({ servers }), {
          status: 200,
          headers: { "x-total-count": String(names.length) },
        });
      },
      sleep: async () => {},
    });
    expect(Object.keys((await client.listProductServers("fr-par-1")) ?? {})).toEqual(names);
    expect(await client.listProductAvailability("fr-par-1")).toMatchObject({
      "TYPE-0": "available",
      "TYPE-123": "available",
    });
    expect(pages).toEqual(["servers 1", "servers 2", "availability 1", "availability 2"]);
  });

  it("refuses to return a truncated inventory when pagination exceeds maxPages", async () => {
    let pagesFetched = 0;
    const client = new ScalewayClient({
      credentials: TEST_CREDS,
      maxPages: 2,
      fetch: async () => {
        pagesFetched += 1;
        return json({
          servers: Array.from({ length: 100 }, (_, i) => ({
            id: `srv-${pagesFetched}-${i}`,
            name: `srv-${i}`,
            state: "running",
          })),
          total_count: 500,
        });
      },
      sleep: async () => {},
    });
    await expect(client.listServers("fr-par-1")).rejects.toThrow(/incomplete inventory/);
    expect(pagesFetched).toBe(2);
  });

  it("maps HTTP 401/403 to CREDENTIALS_INVALID and redacts SCW_SECRET_KEY from errors", async () => {
    const redactor = new Redactor();
    const client = new ScalewayClient({
      credentials: TEST_CREDS,
      redactor,
      fetch: async () => json({ message: `Invalid key ${TEST_CREDS.secretKey}` }, 401),
      sleep: async () => {},
    });
    const err = await client.checkInstancesAccess().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("CREDENTIALS_INVALID");
    expect((err as OpsCrewError).message).not.toContain(TEST_CREDS.secretKey);
    expect((err as OpsCrewError).hint).toContain("SCW_SECRET_KEY");
  });
});

describe("ScalewayClient: a secret at the cut of an error text", () => {
  it("is masked before the text is shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(187)} ${secret} end`;
    const client = new ScalewayClient({
      credentials: TEST_CREDS,
      redactor: new Redactor(),
      fetch: async () => new Response(text, { status: 401 }),
      sleep: async () => {},
    });
    const error = await client.checkInstancesAccess().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });
});
