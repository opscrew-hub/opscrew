import { createPrivateKey } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import {
  fingerprintSha256,
  generateP256,
  localCaCertificate,
  signedLeafCertificate,
} from "@opscrew/core";
import { fakeToken, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ProxmoxClient, readProxmoxCredentials } from "./client";
import {
  assertNotInsecure,
  createHttpsProxmoxTransport,
  loadProxmoxCa,
  normalizeProxmoxEndpoint,
  PROXMOX_ENV,
} from "./tls";

/** Node's code for a certificate from an issuer it doesn't trust (the leaf alone is sent). */
const UNKNOWN_ISSUER = "UNABLE_TO_VERIFY_LEAF_SIGNATURE";

/**
 * The tests that start real HTTPS servers generate keys, sign certificates and make TLS
 * handshakes; on Windows under the gate's parallel load that can pass Vitest's 5-second default
 * (as core's and agents' real-I/O tests did), so they and their requests get more time.
 */
const NETWORK_TEST = { timeout: 30_000 } as const;
const REQUEST_TIMEOUT_MS = 20_000;

function makeCertPair(cn: string, hostname: string) {
  const now = new Date();
  const caPair = generateP256();
  const caKey = createPrivateKey(caPair.privateKey);
  const caCert = localCaCertificate(caKey, { commonName: cn, days: 30, now });

  const leafPair = generateP256();
  const leafKey = createPrivateKey(leafPair.privateKey);
  const leafCert = signedLeafCertificate({
    caKey,
    caCertificate: caCert,
    key: leafKey,
    hostnames: [hostname],
    days: 30,
    now,
  });

  return { caCert, leafCert, leafPrivateKey: leafPair.privateKey };
}

async function withHttpsServer<T>(
  cert: string,
  key: string,
  run: (url: string) => Promise<T>,
  // It listens on `localhost` itself, the address the client tries first. On 127.0.0.1, while
  // `localhost` resolves to ::1 first, another program's listener on [::1] at the same port took
  // the request.
  host: { listen: string; url: string } = { listen: "localhost", url: "localhost" },
): Promise<T> {
  const server = createServer({ cert, key }, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: { version: "8.4.1" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, host.listen, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await run(`https://${host.url}:${port}/api2/json/version`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Whether this machine can listen on `host` (a machine without IPv6 loopback can't on `::1`). */
async function canListen(host: string): Promise<boolean> {
  const server = createTcpServer();
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(0, host, () => resolve(true));
  });
  if (listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  return listening;
}

describe("074 T7403: Proxmox TLS policy, endpoint normalization, and pinned transport", () => {
  it("refuses PROXMOX_VE_INSECURE other than false or 0 and names the guide TLS section", () => {
    expect(() => assertNotInsecure({})).not.toThrow();
    expect(() => assertNotInsecure({ [PROXMOX_ENV.insecure]: "" })).not.toThrow();
    expect(() => assertNotInsecure({ [PROXMOX_ENV.insecure]: "false" })).not.toThrow();
    expect(() => assertNotInsecure({ [PROXMOX_ENV.insecure]: "FALSE" })).not.toThrow();
    expect(() => assertNotInsecure({ [PROXMOX_ENV.insecure]: "0" })).not.toThrow();

    for (const bad of ["1", "true", "TRUE", "yes", "on"]) {
      let caught: unknown;
      try {
        assertNotInsecure({ [PROXMOX_ENV.insecure]: bad });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { hint?: string };
      expect(`${err.message} ${err.hint ?? ""}`).toContain(PROXMOX_ENV.insecure);
      expect(`${err.message} ${err.hint ?? ""}`).toMatch(/docs\/guide\/proxmox\.md#tls/i);
    }
  });

  it("refuses non-https endpoints and normalizes trailing slashes and /api2/json", () => {
    expect(normalizeProxmoxEndpoint("https://pve.example.com:8006")).toBe(
      "https://pve.example.com:8006",
    );
    expect(normalizeProxmoxEndpoint("  https://pve.example.com:8006/  ")).toBe(
      "https://pve.example.com:8006",
    );
    expect(normalizeProxmoxEndpoint("https://pve.example.com:8006/api2/json")).toBe(
      "https://pve.example.com:8006",
    );
    expect(normalizeProxmoxEndpoint("https://pve.example.com:8006/api2/json/")).toBe(
      "https://pve.example.com:8006",
    );

    expect(() => normalizeProxmoxEndpoint("http://pve.example.com:8006")).toThrow(/https/i);
    expect(() => normalizeProxmoxEndpoint("ftp://pve.example.com:8006")).toThrow(/https/i);
    expect(() => normalizeProxmoxEndpoint("not-a-url")).toThrow(/PROXMOX_VE_ENDPOINT/);
    expect(() => normalizeProxmoxEndpoint("https://user:pass@pve.example.com:8006")).toThrow(
      /PROXMOX_VE_ENDPOINT/,
    );
    expect(() => normalizeProxmoxEndpoint("https://pve.example.com:8006/extra/path")).toThrow(
      /PROXMOX_VE_ENDPOINT/,
    );
  });

  it("loads a pinned CA certificate from PROXMOX_VE_CA_FILE and reports its SHA-256 fingerprint", async () => {
    const dir = await tempDir("opscrew-pve-ca-");
    const { caCert } = makeCertPair("Proxmox Test CA", "localhost");
    const caPath = join(dir, "pve-root-ca.pem");
    writeFileSync(caPath, caCert, "utf8");

    const loaded = loadProxmoxCa({ [PROXMOX_ENV.caFile]: caPath });
    expect(loaded.ca).toBe(caCert);
    expect(loaded.trust).toEqual({
      mode: "pinned-ca",
      caFile: caPath,
      caFingerprintSha256: fingerprintSha256(caCert),
    });

    const publicRoots = loadProxmoxCa({});
    expect(publicRoots.ca).toBeUndefined();
    expect(publicRoots.trust).toEqual({ mode: "public-roots" });

    expect(() => loadProxmoxCa({ [PROXMOX_ENV.caFile]: join(dir, "missing.pem") })).toThrow(
      /PROXMOX_VE_CA_FILE/,
    );

    const badPath = join(dir, "not-a-cert.pem");
    writeFileSync(badPath, "hello world", "utf8");
    expect(() => loadProxmoxCa({ [PROXMOX_ENV.caFile]: badPath })).toThrow(/PROXMOX_VE_CA_FILE/);
  });

  it(
    "accepts a local HTTPS server signed by the pinned CA and refuses one signed by a different CA",
    NETWORK_TEST,
    async () => {
      const trusted = makeCertPair("Trusted Proxmox CA", "localhost");
      const untrusted = makeCertPair("Other Proxmox CA", "localhost");

      const pinnedTransport = createHttpsProxmoxTransport({ ca: trusted.caCert });

      // Server signed by the pinned CA succeeds.
      await withHttpsServer(trusted.leafCert, trusted.leafPrivateKey, async (url) => {
        const res = await pinnedTransport({
          url,
          method: "GET",
          headers: { Accept: "application/json" },
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        expect(res.status).toBe(200);
        expect(JSON.parse(res.text)).toEqual({ data: { version: "8.4.1" } });
      });

      // Server signed by a different CA is refused by the pinned transport.
      await withHttpsServer(untrusted.leafCert, untrusted.leafPrivateKey, async (url) => {
        await expect(
          pinnedTransport({
            url,
            method: "GET",
            headers: { Accept: "application/json" },
            timeoutMs: REQUEST_TIMEOUT_MS,
          }),
        ).rejects.toMatchObject({ code: UNKNOWN_ISSUER });
      });

      // Default transport without PROXMOX_VE_CA_FILE also refuses a self-signed CA.
      const defaultTransport = createHttpsProxmoxTransport();
      await withHttpsServer(trusted.leafCert, trusted.leafPrivateKey, async (url) => {
        await expect(
          defaultTransport({
            url,
            method: "GET",
            headers: { Accept: "application/json" },
            timeoutMs: REQUEST_TIMEOUT_MS,
          }),
        ).rejects.toMatchObject({ code: UNKNOWN_ISSUER });
      });
    },
  );

  it(
    "reaches an IPv6-literal endpoint and still checks the certificate's name",
    NETWORK_TEST,
    async (ctx) => {
      ctx.skip(
        !(await canListen("::1")),
        "This machine has no IPv6 loopback (listening on ::1 failed), so the IPv6-literal endpoint test is skipped.",
      );
      const trusted = makeCertPair("Trusted Proxmox CA", "localhost");
      const transport = createHttpsProxmoxTransport({ ca: trusted.caCert });
      // The certificate names only localhost: a TLS name error (not a DNS lookup of "[::1]") shows
      // the request reached the server at [::1] and that verification still applies.
      await withHttpsServer(
        trusted.leafCert,
        trusted.leafPrivateKey,
        async (url) => {
          await expect(
            transport({ url, method: "GET", headers: {}, timeoutMs: REQUEST_TIMEOUT_MS }),
          ).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
        },
        { listen: "::1", url: "[::1]" },
      );
    },
  );
});

describe("074 T7403: the client's CA wiring", () => {
  it(
    "connects through the default transport with the CA read from PROXMOX_VE_CA_FILE, and refuses another CA",
    NETWORK_TEST,
    async () => {
      const trusted = makeCertPair("Trusted Proxmox CA", "localhost");
      const untrusted = makeCertPair("Other Proxmox CA", "localhost");
      const token = fakeToken(
        "opscrew@pve!opscrew={{hex:8}}-{{hex:4}}-{{hex:4}}-{{hex:4}}-{{hex:12}}",
        "ca-wiring",
      );
      const files: Record<string, string> = { "/etc/opscrew/pve-root-ca.pem": trusted.caCert };
      const readFile = (path: string) => {
        const text = files[path];
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return text;
      };

      const clientFor = (endpoint: string): ProxmoxClient => {
        const read = readProxmoxCredentials(
          {
            [PROXMOX_ENV.endpoint]: endpoint,
            [PROXMOX_ENV.apiToken]: token,
            [PROXMOX_ENV.caFile]: "/etc/opscrew/pve-root-ca.pem",
          },
          undefined,
          readFile,
        );
        const credentials = read.credentials;
        if (credentials === undefined) throw new Error(read.invalid ?? "no credentials");
        expect(credentials.trust.mode).toBe("pinned-ca");
        // No transport is injected: the client builds the default one with the pinned CA.
        return new ProxmoxClient({ ...credentials, sleep: async () => {} });
      };

      await withHttpsServer(trusted.leafCert, trusted.leafPrivateKey, async (url) => {
        const client = clientFor(new URL(url).origin);
        const version = await client.get(
          "/version",
          z.object({ version: z.string() }),
          "read version",
        );
        expect(version).toEqual({ version: "8.4.1" });
      });

      await withHttpsServer(untrusted.leafCert, untrusted.leafPrivateKey, async (url) => {
        const client = clientFor(new URL(url).origin);
        await expect(
          client.get("/version", z.object({ version: z.string() }), "read version"),
        ).rejects.toThrow(/TLS verification failed/);
      });
    },
  );
});
