import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { LINODE_API_URL, LinodeClient, readLinodeToken } from "./client";

const TEST_TOKEN = "synthetic-linode-test-token-value";

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("LinodeClient", () => {
  it("reads LINODE_TOKEN, paginates /linode/types, and retries safe GET reads on network error and HTTP 429", async () => {
    expect(readLinodeToken({ LINODE_TOKEN: `  ${TEST_TOKEN}  ` })).toBe(TEST_TOKEN);
    expect(readLinodeToken({ LINODE_TOKEN: "   " })).toBeUndefined();

    let attempts = 0;
    const seenUrls: string[] = [];
    const fetchStub: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${TEST_TOKEN}`);
      if (url.includes("page=1")) {
        attempts += 1;
        if (attempts === 1) throw new Error("socket hang up");
        if (attempts === 2) return json({ errors: [{ reason: "Rate limit exceeded" }] }, 429);
        return json({
          data: [
            {
              id: "g6-nanode-1",
              class: "nanode",
              vcpus: 1,
              memory: 1024,
              disk: 25600,
              price: { hourly: 0.0075, monthly: 5 },
            },
          ],
          page: 1,
          pages: 2,
          results: 2,
        });
      }
      return json({
        data: [
          {
            id: "g6-standard-1",
            class: "standard",
            vcpus: 1,
            memory: 2048,
            disk: 51200,
            price: { hourly: 0.018, monthly: 12 },
          },
        ],
        page: 2,
        pages: 2,
        results: 2,
      });
    };

    const client = new LinodeClient({
      token: TEST_TOKEN,
      fetch: fetchStub,
      sleep: async () => {},
    });
    const types = await client.listTypes();
    expect(types.map((t) => t.id)).toEqual(["g6-nanode-1", "g6-standard-1"]);
    expect(seenUrls).toEqual([
      `${LINODE_API_URL}/linode/types?page=1&page_size=100`,
      `${LINODE_API_URL}/linode/types?page=1&page_size=100`,
      `${LINODE_API_URL}/linode/types?page=1&page_size=100`,
      `${LINODE_API_URL}/linode/types?page=2&page_size=100`,
    ]);
  });

  it("never retries mutating POST requests after a lost response or HTTP 5xx (unknown outcome)", async () => {
    let networkCalls = 0;
    const lostResponseClient = new LinodeClient({
      token: TEST_TOKEN,
      fetch: async () => {
        networkCalls += 1;
        throw new Error("connection reset after write");
      },
      sleep: async () => {},
    });
    const netErr = await lostResponseClient
      .createImage({ disk_id: 11, label: "opscrew-shop" })
      .catch((e: unknown) => e);
    expect(netErr).toBeInstanceOf(OpsCrewError);
    expect((netErr as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((netErr as OpsCrewError).message).toContain("outcome on Linode is unknown");
    expect(networkCalls).toBe(1);

    let serverErrorCalls = 0;
    const serverErrorClient = new LinodeClient({
      token: TEST_TOKEN,
      fetch: async () => {
        serverErrorCalls += 1;
        return json({ errors: [{ reason: "Upstream timeout" }] }, 504);
      },
      sleep: async () => {},
    });
    const httpErr = await serverErrorClient
      .createImage({ disk_id: 11, label: "opscrew-shop" })
      .catch((e: unknown) => e);
    expect(httpErr).toBeInstanceOf(OpsCrewError);
    expect((httpErr as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((httpErr as OpsCrewError).message).toContain("outcome on Linode is unknown");
    expect(serverErrorCalls).toBe(1);

    let rebuildNetCalls = 0;
    const rebuildNetClient = new LinodeClient({
      token: TEST_TOKEN,
      fetch: async () => {
        rebuildNetCalls += 1;
        throw new Error("socket closed after rebuild accepted");
      },
      sleep: async () => {},
    });
    const rebuildNetErr = await rebuildNetClient
      .rebuildInstance(123456, { image: "private/77777", root_pass: "ephemeral-secret" })
      .catch((e: unknown) => e);
    expect(rebuildNetErr).toBeInstanceOf(OpsCrewError);
    expect((rebuildNetErr as OpsCrewError).message).toContain("outcome on Linode is unknown");
    expect(rebuildNetCalls).toBe(1);

    let rebuildHttpCalls = 0;
    const rebuildHttpClient = new LinodeClient({
      token: TEST_TOKEN,
      fetch: async () => {
        rebuildHttpCalls += 1;
        return json({ errors: [{ reason: "Service Unavailable" }] }, 503);
      },
      sleep: async () => {},
    });
    const rebuildHttpErr = await rebuildHttpClient
      .rebuildInstance(123456, { image: "private/77777", root_pass: "ephemeral-secret" })
      .catch((e: unknown) => e);
    expect(rebuildHttpErr).toBeInstanceOf(OpsCrewError);
    expect((rebuildHttpErr as OpsCrewError).message).toContain("outcome on Linode is unknown");
    expect(rebuildHttpCalls).toBe(1);
  });

  it("refuses to return a truncated inventory when pagination exceeds maxPages", async () => {
    let pagesFetched = 0;
    const client = new LinodeClient({
      token: TEST_TOKEN,
      maxPages: 2,
      fetch: async () => {
        pagesFetched += 1;
        return json({
          data: [{ id: pagesFetched, label: `srv-${pagesFetched}`, status: "running" }],
          page: pagesFetched,
          pages: 5,
          results: 5,
        });
      },
      sleep: async () => {},
    });
    await expect(client.listInstances()).rejects.toThrow(/incomplete inventory/);
    expect(pagesFetched).toBe(2);
  });

  it("maps HTTP 401/403 to CREDENTIALS_INVALID and redacts the token from error messages", async () => {
    const redactor = new Redactor();
    const fetchStub: typeof fetch = async () =>
      json({ errors: [{ reason: `Invalid token ${TEST_TOKEN}` }] }, 401);

    const client = new LinodeClient({
      token: TEST_TOKEN,
      fetch: fetchStub,
      redactor,
      sleep: async () => {},
    });
    const error = await client.getProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("CREDENTIALS_INVALID");
    expect((error as OpsCrewError).message).not.toContain(TEST_TOKEN);
    expect((error as OpsCrewError).hint).toContain("LINODE_TOKEN");
  });
});

describe("LinodeClient: a secret at the cut of an error text", () => {
  it("is masked before the text is shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(187)} ${secret} end`;
    const client = new LinodeClient({
      token: TEST_TOKEN,
      fetch: async () => new Response(text, { status: 401 }),
      redactor: new Redactor(),
      sleep: async () => {},
    });
    const error = await client.listTypes().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });
});
