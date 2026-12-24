/**
 * What OpenTofu and Azure's own providers make of a first provision on Azure (issue #540), as far
 * as a plan goes: every kind of compute and of database is planned by the real engine and passes
 * OpsCrew's policies. The providers sign in to a server of this test, so nothing reaches Azure.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`, on Linux: it needs `openssl`, OpenTofu
 * (`OPSCREW_TOFU_BIN` or `tofu` on PATH) and the network, for the providers.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { NodeCommandRunner } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { selectEngine } from "@opscrew/iac-engine";
import { readArtifact } from "@opscrew/plan-schema";
import { blockingPolicyFailures } from "@opscrew/secops";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { managedCloudProject, provisionWithValues } from "../testing/managed-cloud";

const run = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1" && process.platform === "linux";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();
const ID = "00000000-0000-4000-8000-000000000001";

const base64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The answers Azure's providers need before they plan: which cloud, who they are, what is on. */
function answerOf(url: URL, origin: string): object | undefined {
  if (url.pathname === "/metadata/endpoints") {
    return {
      name: "AzureCloud",
      portal: origin,
      resourceManager: `${origin}/`,
      microsoftGraphResourceId: `${origin}/`,
      authentication: {
        loginEndpoint: origin,
        audiences: ["https://management.core.windows.net/", "https://management.azure.com/"],
        tenant: "common",
        identityProvider: "AAD",
      },
      suffixes: { keyVaultDns: "vault.azure.net", storage: "core.windows.net" },
    };
  }
  if (url.pathname.endsWith("/token")) {
    const claims = { aud: origin, appid: ID, oid: ID, tid: ID, sub: ID, exp: 4_000_000_000 };
    return {
      token_type: "Bearer",
      expires_in: 3599,
      access_token: `${base64({ alg: "none", typ: "JWT" })}.${base64(claims)}.${base64({})}`,
    };
  }
  if (url.pathname === `/subscriptions/${ID}/providers`) {
    const names = "App Cache Cdn Compute ContainerRegistry DBforMySQL DBforPostgreSQL KeyVault";
    return {
      value: `${names} ManagedIdentity Network OperationalInsights Storage Web`
        .split(" ")
        .map((name) => ({
          id: `/subscriptions/${ID}/providers/Microsoft.${name}`,
          namespace: `Microsoft.${name}`,
          registrationState: "Registered",
        })),
    };
  }
  if (url.pathname === `/subscriptions/${ID}`) return { subscriptionId: ID, state: "Enabled" };
  return undefined;
}

const secret = (name: string) => ({
  name,
  files: ["src/app.ts"],
  clientExposed: false,
  secretLikely: true,
});

const VARIANTS = [
  { compute: "container-apps", engine: "postgres", sets: [] },
  { compute: "container-apps", engine: "postgres", sets: ["database.zoneRedundant=true"] },
  { compute: "container-apps", engine: "mysql", sets: ["database.zoneRedundant=true"] },
  { compute: "app-service", engine: "postgres", sets: [] },
  { compute: "app-service", engine: undefined, sets: [] },
  { compute: "vm-compose", engine: "mysql", sets: [] },
] as const;

describe.skipIf(!RUN)("a first provision on Azure, planned by the real engine (#540)", () => {
  let dir = "";
  let server: Server | undefined;
  let env: Record<string, string | undefined> = {};
  const unanswered: string[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(path.join(TMP, "opscrew-azure-plan-"));
    const [key, cert, trusted] = ["key.pem", "cert.pem", "trusted.pem"].map((name) =>
      path.join(dir, name),
    ) as [string, string, string];
    await run("openssl", [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost"],
      ...["-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert],
    ]);
    // The registry of the providers is asked over TLS too.
    const system = await readFile("/etc/ssl/certs/ca-certificates.crt", "utf8");
    await writeFile(trusted, `${system}\n${await readFile(cert, "utf8")}`);
    const tls = { key: await readFile(key), cert: await readFile(cert) };
    let origin = "";
    server = createServer(tls, (request, response) => {
      const url = new URL(request.url ?? "/", origin);
      const answer = answerOf(url, origin);
      if (answer === undefined) unanswered.push(`${request.method} ${url.pathname}`);
      response.writeHead(answer === undefined ? 404 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(answer ?? { error: { code: "NotFound", message: "no such" } }));
    });
    await new Promise<void>((resolve) => server?.listen(0, "localhost", resolve));
    const host = `localhost:${(server.address() as AddressInfo).port}`;
    origin = `https://${host}`;
    env = {
      PATH: process.env.PATH,
      HOME: dir,
      SSL_CERT_FILE: trusted,
      TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR ?? dir,
      AZURE_SUBSCRIPTION_ID: ID,
      AZURE_TENANT_ID: ID,
      AZURE_CLIENT_ID: ID,
      AZURE_CLIENT_SECRET: fakeSecret("gitea-token", "client"),
      ARM_METADATA_HOSTNAME: host,
      ARM_ACTIVE_DIRECTORY_AUTHORITY_HOST: origin,
      ARM_RESOURCE_MANAGER_ENDPOINT: origin,
      ARM_RESOURCE_MANAGER_AUDIENCE: origin,
      ARM_DISABLE_INSTANCE_DISCOVERY: "true",
    };
  }, 60_000);

  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    if (dir !== "") await rm(dir, { recursive: true, force: true });
  });

  it.each(VARIANTS)(
    "passes $compute with $engine $sets",
    async (variant) => {
      const { compute, engine: database, sets } = variant;
      const APP_SECRET = fakeSecret("gitea-token", "app");
      const { deps } = await managedCloudProject("azure", {
        deployed: false,
        setFlags: [`compute=${compute}`, ...sets],
        env: { ...env, APP_SECRET },
        facts: {
          envVars: [secret("APP_SECRET"), secret("DATABASE_URL"), secret("REDIS_URL")],
          services: [
            { kind: "redis", evidence: ["dependency:ioredis"], variable: "REDIS_URL" },
            { kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] },
            ...(database === undefined
              ? []
              : [{ kind: database, evidence: ["dependency:prisma"], variable: "DATABASE_URL" }]),
          ],
        },
        cloud: { storedSecrets: async () => [] },
      });
      const engine = await selectEngine("tofu", {
        runner: new NodeCommandRunner(),
        env: deps.env,
        redactor: deps.redactor,
      });
      const plan = await readArtifact("plan", deps.paths.files.plan);
      const { planSummary, policyResults } = await provisionWithValues("azure", deps, {
        plan,
        engine,
        planOnly: true,
      });
      expect(blockingPolicyFailures([...policyResults])).toEqual([]);
      expect(planSummary.changes.length).toBeGreaterThan(10);
      expect(new Set(planSummary.changes.map(({ action }) => action))).toEqual(new Set(["create"]));
      const text = JSON.stringify(planSummary.planJson);
      expect(text).not.toContain(APP_SECRET);
      // The database's first password is asked of nobody and kept nowhere.
      expect(text).not.toMatch(/"administrator_password(_wo)?":"/);
      expect(unanswered).toEqual([]);
    },
    600_000,
  );
});
