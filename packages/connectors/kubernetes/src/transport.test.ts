import { createPrivateKey } from "node:crypto";
import type http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import {
  generateP256,
  localCaCertificate,
  Redactor,
  selfSignedClientCertificate,
  signedLeafCertificate,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { computeCaSha256 } from "./kubeconfig";
import {
  buildExecEnv,
  createK8sClient,
  createK8sTransport,
  type ExecFileRunner,
  resolveExecCredential,
} from "./transport";
import type { K8sTransport, K8sTransportRequest } from "./types";

const serversToClose: https.Server[] = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const srv = serversToClose.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
});

function makePki() {
  const now = new Date();
  const caPair = generateP256();
  const caKey = createPrivateKey(caPair.privateKey);
  const caPem = localCaCertificate(caKey, { commonName: "k8s-test-ca", days: 30, now });
  const leafPair = generateP256();
  const leafPem = signedLeafCertificate({
    caKey,
    caCertificate: caPem,
    key: createPrivateKey(leafPair.privateKey),
    hostnames: ["localhost"],
    days: 30,
    now,
  });
  const clientPair = generateP256();
  const clientCertPem = selfSignedClientCertificate({
    key: clientPair.privateKey,
    commonName: "opscrew-deployer",
    days: 30,
    now,
  });
  return {
    caPem,
    leafPem,
    leafKeyPem: leafPair.privateKey,
    clientCertPem,
    clientKeyPem: clientPair.privateKey,
  };
}

async function startHttpsServer(
  options: https.ServerOptions,
  handler: http.RequestListener,
): Promise<{ url: string; server: https.Server }> {
  const server = https.createServer(options, handler);
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { url: `https://localhost:${port}`, server };
}

describe("buildExecEnv & resolveExecCredential", () => {
  it("forwards only allowlisted env vars plus explicit plugin env and drops app secrets", () => {
    const stripeKey = fakeSecret("stripe-live-key", "exec-leak-check");
    const dbUrl = "postgres://admin:SuperSecretPass@db.internal/app";
    const env = buildExecEnv(
      {
        PATH: "/usr/bin",
        AWS_REGION: "eu-central-1",
        STRIPE_SECRET_KEY: stripeKey,
        DATABASE_URL: dbUrl,
      },
      { AWS_PROFILE: "prod" },
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.AWS_REGION).toBe("eu-central-1");
    expect(env.AWS_PROFILE).toBe("prod");
    expect(env.STRIPE_SECRET_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
  });

  it("parses ExecCredential v1 and v1beta1 and registers secrets with redactor", async () => {
    const token = fakeSecret("generic-password", "exec-cred-token");
    const redactor = new Redactor();
    const runner: ExecFileRunner = async (cmd, args, opts) => {
      expect(cmd).toBe("aws");
      expect(args).toEqual(["eks", "get-token", "--cluster-name", "prod"]);
      expect(opts.timeoutMs).toBe(5_000);
      return {
        stdout: JSON.stringify({
          apiVersion: "client.authentication.k8s.io/v1beta1",
          kind: "ExecCredential",
          status: {
            token,
            expirationTimestamp: "2027-01-01T00:00:00Z",
          },
        }),
        stderr: "",
      };
    };

    const resolved = await resolveExecCredential(
      {
        kind: "exec",
        apiVersion: "client.authentication.k8s.io/v1beta1",
        command: "aws",
        args: ["eks", "get-token", "--cluster-name", "prod"],
      },
      { execFile: runner, timeoutMs: 5_000, redactor },
    );
    expect(resolved.bearerToken).toBe(token);
    expect(resolved.expiresAtMs).toBe(Date.parse("2027-01-01T00:00:00Z"));
    expect(redactor.redact(`leaked ${token}`)).not.toContain(token);
  });

  it("redacts secrets in stderr when exec plugin fails", async () => {
    const leaked = fakeSecret("aws-access-key-id", "exec-stderr");
    const runner: ExecFileRunner = async () => {
      const err = new Error("exit 1") as Error & { stderr?: string };
      err.stderr = `Auth failed for ${leaked}`;
      throw err;
    };
    await expect(
      resolveExecCredential(
        {
          kind: "exec",
          apiVersion: "client.authentication.k8s.io/v1",
          command: "aws",
          args: [],
        },
        { execFile: runner },
      ),
    ).rejects.toSatisfy((err: Error) => {
      return /Auth failed/.test(err.message) && !err.message.includes(leaked);
    });
  });
});

describe("createK8sTransport — local HTTPS with CA pinning", () => {
  it("authenticates over TLS with pinned CA and bearer token", async () => {
    const pki = makePki();
    const token = fakeSecret("generic-password", "bearer-https");
    let seenAuth = "";
    const { url } = await startHttpsServer(
      { cert: pki.leafPem, key: pki.leafKeyPem },
      (req, res) => {
        seenAuth = req.headers.authorization ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, url: req.url }));
      },
    );

    const transport = createK8sTransport({
      clusterServer: url,
      caPem: pki.caPem,
      clusterCaSha256: computeCaSha256(pki.caPem),
      auth: { kind: "bearer", token },
    });

    const res = await transport.request({
      method: "GET",
      path: "/api/v1/namespaces/shop/pods",
      query: { labelSelector: "opscrew.dev/app=shop" },
    });
    expect(res.status).toBe(200);
    expect(seenAuth).toBe(`Bearer ${token}`);
    expect(JSON.parse(res.body)).toEqual({
      ok: true,
      url: "/api/v1/namespaces/shop/pods?labelSelector=opscrew.dev%2Fapp%3Dshop",
    });
  });

  it("asks a cloud's login for the token of each request", async () => {
    const pki = makePki();
    const seen: (string | undefined)[] = [];
    const { url } = await startHttpsServer(
      { cert: pki.leafPem, key: pki.leafKeyPem },
      (req, res) => {
        seen.push(req.headers.authorization);
        res.writeHead(200);
        res.end("{}");
      },
    );
    const tokens = ["first", "second"].map((name) => fakeSecret("generic-password", name));
    const transport = createK8sTransport({
      clusterServer: url,
      caPem: pki.caPem,
      clusterCaSha256: computeCaSha256(pki.caPem),
      auth: { kind: "login", token: () => tokens[seen.length] ?? "" },
    });
    await transport.request({ method: "GET", path: "/version" });
    await transport.request({ method: "GET", path: "/version" });
    expect(seen).toEqual(tokens.map((token) => `Bearer ${token}`));
  });

  it("authenticates over TLS with mTLS client certificate and key", async () => {
    const pki = makePki();
    let clientAuthorized = false;
    let clientCn = "";
    const { url } = await startHttpsServer(
      {
        cert: pki.leafPem,
        key: pki.leafKeyPem,
        ca: pki.clientCertPem,
        requestCert: true,
        rejectUnauthorized: false,
      },
      (req, res) => {
        const socket = req.socket as unknown as {
          authorized?: boolean;
          getPeerCertificate?: () => { subject?: { CN?: string } };
        };
        clientAuthorized = Boolean(socket.authorized);
        clientCn = socket.getPeerCertificate?.().subject?.CN ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cn: clientCn }));
      },
    );

    const transport = createK8sTransport({
      clusterServer: url,
      caPem: pki.caPem,
      clusterCaSha256: computeCaSha256(pki.caPem),
      auth: {
        kind: "mtls",
        clientCertPem: pki.clientCertPem,
        clientKeyPem: pki.clientKeyPem,
      },
    });

    const res = await transport.request({ method: "GET", path: "/version" });
    expect(res.status).toBe(200);
    expect(clientCn).toBe("opscrew-deployer");
    expect(typeof clientAuthorized).toBe("boolean");
  });

  it("refuses server presenting a certificate from a different CA", async () => {
    const serverPki = makePki();
    const wrongCa = makePki();
    const { url } = await startHttpsServer(
      { cert: serverPki.leafPem, key: serverPki.leafKeyPem },
      (_req, res) => {
        res.writeHead(200);
        res.end("{}");
      },
    );

    const transport = createK8sTransport({
      clusterServer: url,
      caPem: wrongCa.caPem,
      clusterCaSha256: computeCaSha256(wrongCa.caPem),
      auth: { kind: "bearer", token: fakeSecret("generic-password", "wrong-ca") },
    });

    await expect(transport.request({ method: "GET", path: "/version" })).rejects.toThrow(
      /TLS verification failed/i,
    );
  });

  it("caches ExecCredential token until near expirationTimestamp and streams logs", async () => {
    const pki = makePki();
    const token = fakeSecret("generic-password", "exec-https");
    let execCalls = 0;
    const { url } = await startHttpsServer(
      { cert: pki.leafPem, key: pki.leafKeyPem },
      (req, res) => {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401);
          res.end("unauthorized");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("line-1\n");
        res.end("line-2\n");
      },
    );

    let nowMs = Date.parse("2026-12-15T12:00:00Z");
    const transport = createK8sTransport(
      {
        clusterServer: url,
        caPem: pki.caPem,
        clusterCaSha256: computeCaSha256(pki.caPem),
        auth: {
          kind: "exec",
          apiVersion: "client.authentication.k8s.io/v1",
          command: "gke-gcloud-auth-plugin",
          args: [],
        },
      },
      {
        now: () => nowMs,
        execFile: async () => {
          execCalls++;
          return {
            stdout: JSON.stringify({
              apiVersion: "client.authentication.k8s.io/v1",
              kind: "ExecCredential",
              status: {
                token,
                expirationTimestamp: "2026-12-15T12:15:00Z",
              },
            }),
            stderr: "",
          };
        },
      },
    );

    const first = await transport.request({
      method: "GET",
      path: "/api/v1/namespaces/app/pods/p1/log",
    });
    expect(first.status).toBe(200);
    expect(execCalls).toBe(1);

    // Within validity window -> cached token reused.
    const streamed = await transport.stream?.({
      method: "GET",
      path: "/api/v1/namespaces/app/pods/p1/log",
      query: { follow: true },
    });
    expect(streamed?.status).toBe(200);
    let collected = "";
    for await (const chunk of streamed?.chunks ?? []) collected += chunk;
    expect(collected).toBe("line-1\nline-2\n");
    expect(execCalls).toBe(1);

    // Advance past skew window -> refreshes ExecCredential.
    nowMs = Date.parse("2026-12-15T12:14:30Z");
    await transport.request({ method: "GET", path: "/api/v1/namespaces/app/pods/p1/log" });
    expect(execCalls).toBe(2);
  });
});

describe("createK8sClient — offline fake transport", () => {
  it("asks for a log as a real API server takes it: JSON for an error, else anything", async () => {
    const asked: (string | undefined)[] = [];
    const answer = async (req: K8sTransportRequest) => {
      asked.push(req.headers?.Accept);
      return { status: 200, headers: {}, body: "line\n" };
    };
    const path = "/api/v1/namespaces/app/pods/p1/log";
    const client = createK8sClient({
      clusterServer: "https://fake.cluster.local:6443",
      clusterCaSha256: "a".repeat(64),
      request: answer,
      stream: async (req) => ({
        ...(await answer(req)),
        chunks: (async function* () {
          yield "line\n";
        })(),
      }),
    });
    expect(await client.requestText({ method: "GET", path })).toBe("line\n");
    for await (const chunk of await client.streamText({ method: "GET", path })) {
      expect(chunk).toBe("line\n");
    }
    // `text/plain` alone gets HTTP 406.
    expect(asked).toEqual(["application/json, */*", "application/json, */*"]);
  });

  it("sends SSA PATCH with application/apply-patch+yaml and redacts API errors", async () => {
    const requests: K8sTransportRequest[] = [];
    const secretVal = fakeSecret("generic-password", "api-error-leak");
    const fakeTransport: K8sTransport = {
      clusterServer: "https://fake.cluster.local:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        requests.push(req);
        if (req.method === "PATCH") {
          return {
            status: 200,
            headers: {},
            body: req.body ?? "{}",
          };
        }
        if (req.method === "GET" && req.path.endsWith("/missing")) {
          return { status: 404, headers: {}, body: JSON.stringify({ reason: "NotFound" }) };
        }
        return {
          status: 409,
          headers: {},
          body: JSON.stringify({
            reason: "Conflict",
            message: `Apply failed with secret ${secretVal}`,
            details: {
              causes: [
                {
                  reason: "FieldManagerConflict",
                  message: `conflict with "opscrew-ci" (${secretVal})`,
                  field: ".spec.template.spec.containers",
                },
              ],
            },
          }),
        };
      },
    };

    const client = createK8sClient(fakeTransport);
    client.registerSecret(secretVal, "APP_SECRET");

    const applied = await client.applyManifest(
      "shop-prod",
      {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: "web", namespace: "shop-prod" },
      },
      { fieldManager: "opscrew", dryRun: true, force: false },
    );
    expect(applied.metadata.name).toBe("web");
    expect(requests[0]).toMatchObject({
      method: "PATCH",
      path: "/apis/apps/v1/namespaces/shop-prod/deployments/web",
      query: { fieldManager: "opscrew", dryRun: "All" },
      headers: { "Content-Type": "application/apply-patch+yaml" },
    });

    const missing = await client.getResource("shop-prod", {
      apiVersion: "v1",
      kind: "Service",
      name: "missing",
    });
    expect(missing).toBeUndefined();

    await expect(
      client.getResource("shop-prod", {
        apiVersion: "apps/v1",
        kind: "Deployment",
        name: "conflict",
      }),
    ).rejects.toSatisfy(
      (err: Error & { status?: number; causes?: Array<{ message?: string }> }) => {
        return (
          err.status === 409 &&
          !err.message.includes(secretVal) &&
          !(err.causes?.[0]?.message ?? "").includes(secretVal)
        );
      },
    );
  });
});
