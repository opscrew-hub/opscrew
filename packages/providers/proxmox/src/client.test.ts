import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret, fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ProxmoxClient, parseProxmoxApiToken, readProxmoxCredentials } from "./client";
import { PROXMOX_ENV, type ProxmoxTransport, type ProxmoxTransportRequest } from "./tls";

const SAMPLE_TOKEN_TEMPLATE =
  "opscrew@pve!opscrew={{hex:8}}-{{hex:4}}-{{hex:4}}-{{hex:4}}-{{hex:12}}";

function makeFakeToken(seed = "t7403"): { raw: string; secret: string } {
  const raw = fakeToken(SAMPLE_TOKEN_TEMPLATE, seed);
  const secret = raw.slice(raw.indexOf("=") + 1);
  return { raw, secret };
}

describe("074 T7403: Proxmox API token parsing and redaction", () => {
  it("parses a valid USER@REALM!TOKENID=SECRET token and registers both raw and secret with redactor", () => {
    const { raw, secret } = makeFakeToken("parse");
    const redactor = new Redactor();

    const parsed = parseProxmoxApiToken(raw, redactor);
    expect(parsed.user).toBe("opscrew");
    expect(parsed.realm).toBe("pve");
    expect(parsed.tokenId).toBe("opscrew");
    expect(parsed.secret).toBe(secret);
    expect(parsed.headerValue).toBe(`PVEAPIToken=${raw}`);

    expect(redactor.redact(`full=${raw} secret=${secret}`)).not.toContain(raw);
    expect(redactor.redact(`full=${raw} secret=${secret}`)).not.toContain(secret);
  });

  it("refuses malformed tokens plainly without leaking the token or secret", () => {
    const redactor = new Redactor();
    const malformed = `not-a-realm-token=${fakeToken("{{hex:32}}", "malformed")}`;
    const secretPart = malformed.slice(malformed.indexOf("=") + 1);

    let caught: unknown;
    try {
      parseProxmoxApiToken(malformed, redactor);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OpsCrewError);
    const err = caught as OpsCrewError;
    expect(err.code).toBe("CREDENTIALS_INVALID");
    expect(err.message).not.toContain(malformed);
    expect(err.message).not.toContain(secretPart);
    expect(redactor.redact(secretPart)).not.toContain(secretPart);

    for (const bad of ["", "opscrew@pve", "opscrew@pve!tok=", "opscrew@pve!tok=short"]) {
      expect(() => parseProxmoxApiToken(bad, redactor)).toThrow(OpsCrewError);
    }
  });

  it("refuses a root@pam token and points to the guide's opscrew@pve user, role and token", () => {
    const raw = fakeToken(
      "root@pam!opscrew={{hex:8}}-{{hex:4}}-{{hex:4}}-{{hex:4}}-{{hex:12}}",
      "root",
    );
    const secret = raw.slice(raw.indexOf("=") + 1);
    const redactor = new Redactor();

    let caught: unknown;
    try {
      parseProxmoxApiToken(raw, redactor);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OpsCrewError);
    const err = caught as OpsCrewError;
    expect(err.code).toBe("CREDENTIALS_INVALID");
    expect(err.message).toContain("root@pam");
    expect(err.hint).toContain("pveum user add opscrew@pve");
    expect(err.hint).toContain("pveum role add OpsCrew");
    expect(err.hint).toContain("pveum user token add opscrew@pve opscrew --privsep 0");
    expect(`${err.message} ${err.hint}`).not.toContain(secret);

    // readProxmoxCredentials keeps the hint in its `invalid` text.
    const read = readProxmoxCredentials(
      { [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006", [PROXMOX_ENV.apiToken]: raw },
      redactor,
    );
    expect(read.credentials).toBeUndefined();
    expect(read.invalid).toContain("root@pam");
    expect(read.invalid).toContain("pveum user add opscrew@pve");
  });

  it("reads credentials from env, registers secrets before errors, and refuses PROXMOX_VE_INSECURE", () => {
    const { raw, secret } = makeFakeToken("env");
    const redactor = new Redactor();

    const missing = readProxmoxCredentials({}, redactor);
    expect(missing.missing).toEqual([PROXMOX_ENV.endpoint, PROXMOX_ENV.apiToken]);

    expect(() =>
      readProxmoxCredentials(
        {
          [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006",
          [PROXMOX_ENV.apiToken]: raw,
          [PROXMOX_ENV.insecure]: "1",
        },
        redactor,
      ),
    ).toThrow(/PROXMOX_VE_INSECURE/);
    // Secret was registered with the redactor even though validation stopped.
    expect(redactor.redact(secret)).not.toContain(secret);

    const ok = readProxmoxCredentials(
      {
        [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006/api2/json/",
        [PROXMOX_ENV.apiToken]: raw,
      },
      redactor,
    );
    expect(ok.missing).toEqual([]);
    expect(ok.invalid).toBeUndefined();
    expect(ok.credentials?.endpoint).toBe("https://pve.example.com:8006");
    expect(ok.credentials?.trust).toEqual({ mode: "public-roots" });
  });
});

describe("074 T7403: ProxmoxClient requests, errors, retries, and UPID task polling", () => {
  it("sends Authorization header, validates responses with zod, and strips secrets from errors", async () => {
    const { raw, secret } = makeFakeToken("req");
    const redactor = new Redactor();
    const calls: ProxmoxTransportRequest[] = [];
    const transport: ProxmoxTransport = async (req) => {
      calls.push(req);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({ data: { version: "8.4.1", release: "8.4" } }),
      };
    };

    const client = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006/api2/json",
      token: parseProxmoxApiToken(raw, redactor),
      transport,
      redactor,
    });

    const version = await client.get(
      "/version",
      z.object({ version: z.string(), release: z.string() }),
      "check Proxmox VE version",
    );
    expect(version).toEqual({ version: "8.4.1", release: "8.4" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://pve.example.com:8006/api2/json/version");
    expect(calls[0]?.headers.Authorization).toBe(`PVEAPIToken=${raw}`);

    // Zod failure reports unexpected response without leaking secrets.
    const badTransport: ProxmoxTransport = async () => ({
      status: 200,
      headers: {},
      text: JSON.stringify({ data: { wrong: secret } }),
    });
    const badClient = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006",
      token: parseProxmoxApiToken(raw, redactor),
      transport: badTransport,
      redactor,
    });
    let caught: unknown;
    try {
      await badClient.get("/version", z.object({ version: z.string() }), "read version");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OpsCrewError);
    expect((caught as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((caught as OpsCrewError).message).not.toContain(secret);
    expect((caught as OpsCrewError).message).not.toContain(raw);
  });

  it("handles 401 and 403 (naming the missing Proxmox privilege) and never echoes the token", async () => {
    const { raw, secret } = makeFakeToken("auth");
    const redactor = new Redactor();

    const client401 = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006",
      token: parseProxmoxApiToken(raw, redactor),
      redactor,
      transport: async () => ({
        status: 401,
        headers: {},
        text: `authentication failure for ${raw}`,
      }),
    });
    await expect(
      client401.get("/version", z.object({ version: z.string() }), "read version"),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(OpsCrewError);
      const e = err as OpsCrewError;
      expect(e.code).toBe("CREDENTIALS_INVALID");
      expect(e.message).not.toContain(raw);
      expect(e.message).not.toContain(secret);
      return true;
    });

    const client403 = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006",
      token: parseProxmoxApiToken(raw, redactor),
      redactor,
      transport: async () => ({
        status: 403,
        headers: {},
        text: JSON.stringify({
          data: null,
          message: "Permission check failed (/pool/opscrew, VM.Allocate)\n",
        }),
      }),
    });
    await expect(
      client403.get("/pools/opscrew", z.unknown(), "read pool opscrew"),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(OpsCrewError);
      const e = err as OpsCrewError;
      expect(e.code).toBe("CREDENTIALS_INVALID");
      expect(e.message).toContain("VM.Allocate");
      expect(e.message).toContain("/pool/opscrew");
      expect(e.message).not.toContain(secret);
      return true;
    });
  });

  it("retries 5xx for reads (GET) only and never retries writes (POST/PUT/DELETE)", async () => {
    const { raw } = makeFakeToken("retry");
    const sleeps: number[] = [];
    let getCalls = 0;
    let postCalls = 0;

    const transport: ProxmoxTransport = async (req) => {
      if (req.method === "GET") {
        getCalls += 1;
        if (getCalls < 3) {
          return { status: 503, headers: {}, text: "temporarily unavailable" };
        }
        return { status: 200, headers: {}, text: JSON.stringify({ data: { ok: true } }) };
      }
      postCalls += 1;
      return { status: 502, headers: {}, text: "bad gateway" };
    };

    const client = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006",
      token: parseProxmoxApiToken(raw),
      transport,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await client.get("/version", z.object({ ok: z.boolean() }), "read version");
    expect(res).toEqual({ ok: true });
    expect(getCalls).toBe(3);
    expect(sleeps).toHaveLength(2);

    await expect(
      client.post("/nodes/pve/qemu/100/snapshot", z.string(), "take snapshot", {
        snapname: "opscrew-20261207-0700",
      }),
    ).rejects.toThrow(/502/);
    expect(postCalls).toBe(1);
  });

  it("polls a UPID until stopped, fails with Proxmox exitstatus on error, and enforces injected clock timeout", async () => {
    const { raw } = makeFakeToken("upid");
    const upid = "UPID:pve:00001234:00005678:67540000:qmsnapshot:100:opscrew@pve!opscrew:";

    // 1. Succeeds when task transitions running -> stopped (OK).
    let nowMs = 1_000_000;
    let polls = 0;
    const okClient = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006",
      token: parseProxmoxApiToken(raw),
      now: () => new Date(nowMs),
      sleep: async (ms) => {
        nowMs += ms;
      },
      taskPollIntervalMs: 1_000,
      taskTimeoutMs: 10_000,
      transport: async () => {
        polls += 1;
        if (polls < 3) {
          return {
            status: 200,
            headers: {},
            text: JSON.stringify({ data: { status: "running" } }),
          };
        }
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({ data: { status: "stopped", exitstatus: "OK", upid } }),
        };
      },
    });

    const done = await okClient.waitForTask("pve", upid, "create snapshot");
    expect(done.status).toBe("stopped");
    expect(done.exitstatus).toBe("OK");
    expect(polls).toBe(3);

    // 2. Fails with Proxmox's exact exitstatus when stopped with non-OK status.
    const failClient = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006",
      token: parseProxmoxApiToken(raw),
      now: () => new Date(nowMs),
      sleep: async (ms) => {
        nowMs += ms;
      },
      transport: async () => ({
        status: 200,
        headers: {},
        text: JSON.stringify({
          data: { status: "stopped", exitstatus: "TASK ERROR: storage does not support snapshots" },
        }),
      }),
    });
    await expect(failClient.waitForTask("pve", upid, "create snapshot")).rejects.toThrow(
      /storage does not support snapshots/,
    );

    // 3. Stops when injected clock reaches timeoutMs.
    let clockMs = 5_000_000;
    const timeoutClient = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006",
      token: parseProxmoxApiToken(raw),
      now: () => new Date(clockMs),
      sleep: async (ms) => {
        clockMs += ms;
      },
      taskPollIntervalMs: 2_000,
      taskTimeoutMs: 5_000,
      transport: async () => ({
        status: 200,
        headers: {},
        text: JSON.stringify({ data: { status: "running" } }),
      }),
    });
    await expect(timeoutClient.waitForTask("pve", upid, "create snapshot")).rejects.toThrow(
      /did not finish/i,
    );
    expect(clockMs).toBe(5_005_000);
  });
});

describe("ProxmoxClient: a secret at the cut of an error text", () => {
  it("is masked before the text is shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(227)} ${secret} end`;
    const redactor = new Redactor();
    const client = new ProxmoxClient({
      endpoint: "https://pve.example.com:8006",
      token: parseProxmoxApiToken(makeFakeToken("cut").raw, redactor),
      redactor,
      transport: async () => ({ status: 400, headers: {}, text }),
    });
    const error = await client
      .get("/version", z.unknown(), "read version")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });
});
