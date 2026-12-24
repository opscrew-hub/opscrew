import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  NETCUP_API_URL,
  NETCUP_ENV,
  NETCUP_TOKEN_URL,
  NETCUP_USERINFO_URL,
  NetcupClient,
  readNetcupCredentials,
} from "./client";

function makeRedactor(): ProviderRedactor & { literals: string[] } {
  const literals: string[] = [];
  return {
    literals,
    addLiteral(value: string) {
      literals.push(value);
    },
    redact(text: string) {
      let out = text;
      for (const secret of literals) {
        if (secret) out = out.replaceAll(secret, "[REDACTED]");
      }
      return out;
    },
    redactDeep<T>(value: T): T {
      return value;
    },
  };
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.test-signature`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("readNetcupCredentials", () => {
  it("reports missing NETCUP_SCP_REFRESH_TOKEN when unset or blank", () => {
    expect(readNetcupCredentials({})).toEqual({ missing: [NETCUP_ENV.refreshToken] });
    expect(readNetcupCredentials({ [NETCUP_ENV.refreshToken]: "   " })).toEqual({
      missing: [NETCUP_ENV.refreshToken],
    });
  });

  it("refuses non-integer NETCUP_SCP_USER_ID values", () => {
    const res = readNetcupCredentials({
      [NETCUP_ENV.refreshToken]: "offline-refresh-token-value",
      [NETCUP_ENV.userId]: "not-a-number",
    });
    expect(res.credentials).toBeUndefined();
    expect(res.invalid).toMatch(/positive integer/i);
  });

  it("reads valid credentials and immediately registers the refresh token with the redactor", () => {
    const redactor = makeRedactor();
    const res = readNetcupCredentials(
      {
        [NETCUP_ENV.refreshToken]: "  offline-refresh-token-value  ",
        [NETCUP_ENV.userId]: "4242",
      },
      redactor,
    );
    expect(res).toEqual({
      credentials: { refreshToken: "offline-refresh-token-value", userId: 4242 },
      missing: [],
    });
    expect(redactor.literals).toContain("offline-refresh-token-value");
  });
});

describe("NetcupClient OIDC auth, token rotation, userId resolution, and tasks", () => {
  it("caches access tokens in memory and refreshes when within the 60s expiry margin", async () => {
    let nowMs = 1_700_000_000_000;
    let tokenCalls = 0;
    const redactor = makeRedactor();

    const fakeFetch: FetchLike = async (url) => {
      if (String(url) === NETCUP_TOKEN_URL) {
        tokenCalls += 1;
        return jsonResponse({
          access_token: makeFakeJwt({ sub: "u", userId: 99, call: tokenCalls }),
          expires_in: 300,
        });
      }
      if (String(url) === `${NETCUP_API_URL}/api/v1/servers`) {
        return jsonResponse([]);
      }
      return jsonResponse({ message: "not found" }, 404);
    };

    const client = new NetcupClient({
      credentials: { refreshToken: "initial-refresh-tok" },
      fetch: fakeFetch,
      redactor,
      now: () => new Date(nowMs),
      sleep: async () => {},
    });

    await client.listServers();
    await client.listServers();
    expect(tokenCalls).toBe(1);
    expect(client.didRotateRefreshToken).toBe(false);

    // Advance into the 60-second renewal margin (250s elapsed out of 300s).
    nowMs += 250_000;
    await client.listServers();
    expect(tokenCalls).toBe(2);
    expect(redactor.literals.length).toBeGreaterThanOrEqual(3); // refresh + 2 access tokens
  });

  it("handles Keycloak refresh-token rotation in memory without leaking either token (FR-6307)", async () => {
    let nowMs = 1_700_000_000_000;
    const seenRefreshTokens: string[] = [];
    const redactor = makeRedactor();

    const initialRefresh = "initial-offline-refresh-token-111";
    const rotatedRefresh = "rotated-offline-refresh-token-222";
    const firstAccess = makeFakeJwt({ userId: 77, n: 1 });
    const secondAccess = makeFakeJwt({ userId: 77, n: 2 });

    const fakeFetch: FetchLike = async (url, init) => {
      if (String(url) === NETCUP_TOKEN_URL) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const sent = params.get("refresh_token") ?? "";
        seenRefreshTokens.push(sent);
        if (seenRefreshTokens.length === 1) {
          return jsonResponse({
            access_token: firstAccess,
            expires_in: 120,
            refresh_token: rotatedRefresh,
          });
        }
        return jsonResponse({
          access_token: secondAccess,
          expires_in: 120,
        });
      }
      return jsonResponse([]);
    };

    const client = new NetcupClient({
      credentials: { refreshToken: initialRefresh },
      fetch: fakeFetch,
      redactor,
      now: () => new Date(nowMs),
      sleep: async () => {},
    });

    await client.listServers();
    expect(client.didRotateRefreshToken).toBe(true);
    expect(redactor.literals).toContain(initialRefresh);
    expect(redactor.literals).toContain(rotatedRefresh);
    expect(redactor.literals).toContain(firstAccess);

    // Force a second refresh and verify the rotated token is sent, not the stale initial token.
    nowMs += 100_000;
    await client.listServers();
    expect(seenRefreshTokens).toEqual([initialRefresh, rotatedRefresh]);
    expect(redactor.literals).toContain(secondAccess);
  });

  it("resolves userId from JWT claims, falls back to /userinfo, and fails plainly if absent", async () => {
    const tokenWithoutUserId = makeFakeJwt({ sub: "non-numeric-uuid" });

    // Case 1: /userinfo returns numeric user_id
    const clientWithUserInfo = new NetcupClient({
      credentials: { refreshToken: "tok-a" },
      fetch: async (url) => {
        if (String(url) === NETCUP_TOKEN_URL) {
          return jsonResponse({ access_token: tokenWithoutUserId, expires_in: 300 });
        }
        if (String(url) === NETCUP_USERINFO_URL) {
          return jsonResponse({ sub: "non-numeric-uuid", user_id: "5150" });
        }
        return jsonResponse({}, 404);
      },
      sleep: async () => {},
    });
    expect(await clientWithUserInfo.getUserId()).toBe(5150);

    // Case 2: Neither JWT nor /userinfo carries a numeric userId -> PHASE_PRECONDITION naming NETCUP_SCP_USER_ID
    const clientWithoutUserId = new NetcupClient({
      credentials: { refreshToken: "tok-b" },
      fetch: async (url) => {
        if (String(url) === NETCUP_TOKEN_URL) {
          return jsonResponse({ access_token: tokenWithoutUserId, expires_in: 300 });
        }
        if (String(url) === NETCUP_USERINFO_URL) {
          return jsonResponse({ sub: "non-numeric-uuid" });
        }
        return jsonResponse({}, 404);
      },
      sleep: async () => {},
    });
    await expect(clientWithoutUserId.getUserId()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining(NETCUP_ENV.userId),
    });
  });

  it("maps 400/401 token errors to CREDENTIALS_INVALID without exposing the refresh token", async () => {
    const secret = "super-secret-offline-token-value";
    const client = new NetcupClient({
      credentials: { refreshToken: secret },
      fetch: async () =>
        jsonResponse({ error: "invalid_grant", error_description: "Token is not active" }, 400),
      sleep: async () => {},
    });

    try {
      await client.listServers();
      expect.unreachable("should have thrown CREDENTIALS_INVALID");
    } catch (err) {
      expect(err).toBeInstanceOf(OpsCrewError);
      expect((err as OpsCrewError).code).toBe("CREDENTIALS_INVALID");
      expect((err as OpsCrewError).message).not.toContain(secret);
    }
  });

  it("polls SCP async tasks until FINISHED and fails plainly on ERROR or timeout", async () => {
    let states = ["PENDING", "RUNNING", "FINISHED"];
    let idx = 0;

    const client = new NetcupClient({
      credentials: { refreshToken: "tok-task", userId: 12 },
      fetch: async (url) => {
        if (String(url) === NETCUP_TOKEN_URL) {
          return jsonResponse({ access_token: makeFakeJwt({ userId: 12 }), expires_in: 300 });
        }
        if (String(url).endsWith("/api/v1/tasks/task-1")) {
          const state = states[Math.min(idx++, states.length - 1)];
          return jsonResponse({ uuid: "task-1", state });
        }
        if (String(url).endsWith("/api/v1/tasks/task-fail")) {
          return jsonResponse({
            uuid: "task-fail",
            state: "ERROR",
            responseError: { message: "Disk busy" },
          });
        }
        return jsonResponse({}, 404);
      },
      sleep: async () => {},
    });

    const finished = await client.waitForTask("task-1", "snapshotting server", {
      intervalMs: 1,
      timeoutMs: 1000,
    });
    expect(finished.state).toBe("FINISHED");

    await expect(
      client.waitForTask("task-fail", "snapshotting server", { intervalMs: 1, timeoutMs: 1000 }),
    ).rejects.toThrow(/Disk busy/);

    states = ["RUNNING"];
    idx = 0;
    let nowMs = 1_700_000_000_000;
    const timeoutClient = new NetcupClient({
      credentials: { refreshToken: "tok-timeout", userId: 12 },
      fetch: async (url) => {
        if (String(url) === NETCUP_TOKEN_URL) {
          return jsonResponse({ access_token: makeFakeJwt({ userId: 12 }), expires_in: 300 });
        }
        return jsonResponse({ uuid: "task-hang", state: "RUNNING" });
      },
      now: () => new Date(nowMs),
      sleep: async (ms) => {
        nowMs += ms;
      },
    });
    await expect(
      timeoutClient.waitForTask("task-hang", "reapplying firewall", {
        intervalMs: 50,
        timeoutMs: 100,
      }),
    ).rejects.toThrow(/did not finish reapplying firewall/i);
  });
});

describe("NetcupClient: a secret at the cut of an error text", () => {
  it("is masked before the text is shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(227)} ${secret} end`;
    const client = new NetcupClient({
      credentials: { refreshToken: "offline-refresh-token-value" },
      redactor: new Redactor(),
      fetch: async () => new Response(text, { status: 400 }),
      sleep: async () => {},
    });
    const error = await client.getUserId().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });
});
