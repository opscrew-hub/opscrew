import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { createDnssrvClient, DNSSRV_DEFAULT_URL } from "./client";

const TOKEN = fakeSecret("dnssrv-cli-token");

interface Call {
  url: string;
  method: string;
  authorization: string | undefined;
  body: unknown;
}

/** A client whose API answers `answer` to every call, recording each one. */
function client(
  answer: { status: number; body: unknown },
  env: Record<string, string | undefined> = { OPSCREW_DNSSRV_TOKEN: TOKEN },
) {
  const calls: Call[] = [];
  const redactor = new Redactor();
  const api = createDnssrvClient({
    env,
    redactor,
    fetch: async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        authorization: headers.authorization,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { api, calls, redactor };
}

const RECORD = {
  id: "0b8b3f0e-6f43-4d0b-9a49-2b9b3c1d6e7f",
  name: "app",
  fqdn: "app.example.com",
  type: "A",
  content: "203.0.113.10",
  ttl: 300,
  managedBy: "opscrew",
};

describe("the OpsCrew Managed DNS client (#187)", () => {
  it("reads the zone from the default URL with the management token", async () => {
    const { api, calls } = client({
      status: 200,
      body: {
        zone: "example.com",
        status: "active",
        nameservers: ["ns1.opscrew.dev", "ns2.opscrew.dev"],
      },
    });
    await expect(api.zone("example.com")).resolves.toEqual({
      zone: "example.com",
      status: "active",
      nameservers: ["ns1.opscrew.dev", "ns2.opscrew.dev"],
    });
    expect(calls).toEqual([
      {
        url: `${DNSSRV_DEFAULT_URL}/cli/zones/example.com`,
        method: "GET",
        authorization: `Bearer ${TOKEN}`,
        body: undefined,
      },
    ]);
  });

  it("takes OPSCREW_DNSSRV_URL without its trailing slash", async () => {
    const { api, calls } = client(
      { status: 200, body: { zone: "example.com", records: [] } },
      { OPSCREW_DNSSRV_TOKEN: TOKEN, OPSCREW_DNSSRV_URL: "https://dns.test.example/m/dnssrv/" },
    );
    await api.records("example.com", "app.example.com");
    expect(calls[0]?.url).toBe(
      "https://dns.test.example/m/dnssrv/cli/zones/example.com/records?hostname=app.example.com",
    );
  });

  it("lists a hostname's records", async () => {
    const { api } = client({ status: 200, body: { zone: "example.com", records: [RECORD] } });
    await expect(api.records("example.com", "app.example.com")).resolves.toEqual([RECORD]);
  });

  it("replaces a hostname's records of the types given, and deletes types", async () => {
    const put = client({
      status: 200,
      body: { ok: true, zone: "example.com", hostname: "app.example.com", records: [RECORD] },
    });
    await put.api.replace("example.com", "app.example.com", [
      { type: "A", content: "203.0.113.10", ttl: 300 },
    ]);
    expect(put.calls[0]).toMatchObject({
      url: `${DNSSRV_DEFAULT_URL}/cli/zones/example.com/records`,
      method: "PUT",
      body: {
        hostname: "app.example.com",
        records: [{ type: "A", content: "203.0.113.10", ttl: 300 }],
      },
    });

    const del = client({ status: 200, body: { ok: true, deleted: 1 } });
    await expect(del.api.remove("example.com", "app.example.com", ["AAAA"])).resolves.toBe(1);
    expect(del.calls[0]).toMatchObject({
      method: "DELETE",
      body: { hostname: "app.example.com", types: ["AAAA"] },
    });
  });

  it("stops before any call without a token, saying where it comes from", async () => {
    const { api, calls } = client({ status: 200, body: {} }, {});
    await expect(api.zone("example.com")).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      message: expect.stringContaining("OPSCREW_DNSSRV_TOKEN"),
    });
    expect(calls).toEqual([]);
  });

  it("says what each refusal means and what to do, never printing the token", async () => {
    const cases: { status: number; code: string; expected: RegExp; errorCode: string }[] = [
      {
        status: 401,
        code: "unauthorized",
        expected: /OPSCREW_DNSSRV_TOKEN was refused/,
        errorCode: "CREDENTIALS_INVALID",
      },
      {
        status: 403,
        code: "project_read_only",
        expected: /read-only/,
        errorCode: "PHASE_PRECONDITION",
      },
      {
        status: 404,
        code: "zone_not_found",
        expected: /example\.com is not in OpsCrew Managed DNS/,
        errorCode: "PHASE_PRECONDITION",
      },
      {
        status: 409,
        code: "record_conflict",
        expected: /OpsCrew did not create/,
        errorCode: "PHASE_PRECONDITION",
      },
      {
        status: 429,
        code: "rate_limited",
        expected: /Try again in a minute/,
        errorCode: "PROVIDER_ERROR",
      },
      { status: 500, code: "internal", expected: /HTTP 500/, errorCode: "PROVIDER_ERROR" },
    ];
    for (const { status, code, expected, errorCode } of cases) {
      const { api } = client({
        status,
        body: { error: { code, message: `synthetic ${code} with ${TOKEN}` } },
      });
      const failure = await api.zone("example.com").catch((error: unknown) => error);
      expect(failure, code).toBeInstanceOf(OpsCrewError);
      const { message, code: actual } = failure as OpsCrewError;
      expect(actual, code).toBe(errorCode);
      expect(message, code).toMatch(expected);
      expect(message, code).not.toContain(TOKEN);
    }
  });

  it("refuses an answer that isn't the API's shape", async () => {
    const { api } = client({
      status: 200,
      body: { zone: "example.com", records: [{ type: "MX" }] },
    });
    await expect(api.records("example.com")).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });
});

describe("the OpsCrew Managed DNS client's second round (#187)", () => {
  it("never sends the token to an address that isn't HTTPS, or carries a login, query or fragment", async () => {
    for (const url of [
      "http://dns.example.com/m/dnssrv",
      "https://user:pass@dns.example.com/m/dnssrv",
      "https://dns.example.com/m/dnssrv?x=1",
      "https://dns.example.com/m/dnssrv#top",
      "not a url",
    ]) {
      const { api, calls } = client(
        { status: 200, body: {} },
        { OPSCREW_DNSSRV_TOKEN: TOKEN, OPSCREW_DNSSRV_URL: url },
      );
      await expect(api.zone("example.com"), url).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(calls, url).toEqual([]);
    }
    const local = client(
      { status: 200, body: { zone: "example.com", records: [] } },
      { OPSCREW_DNSSRV_TOKEN: TOKEN, OPSCREW_DNSSRV_URL: "http://localhost:8787/m/dnssrv" },
    );
    await local.api.records("example.com");
    expect(local.calls[0]?.url).toBe(
      "http://localhost:8787/m/dnssrv/cli/zones/example.com/records",
    );
  });

  it("lists every record type the zone holds", async () => {
    const txt = { ...RECORD, type: "TXT", content: "v=spf1 -all", managedBy: "user" };
    const { api } = client({ status: 200, body: { zone: "example.com", records: [RECORD, txt] } });
    await expect(api.records("example.com")).resolves.toEqual([RECORD, txt]);
  });

  it("carries the HTTP status and the API's code on a refusal", async () => {
    const { api } = client({
      status: 403,
      body: { error: { code: "project_read_only", message: "read-only" } },
    });
    await expect(api.zone("example.com")).rejects.toMatchObject({
      status: 403,
      apiCode: "project_read_only",
    });
  });
});
