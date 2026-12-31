import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  applyGcpOverrides,
  createGcpConnector,
  designGcpTarget,
  GCP_MANAGED_PROVIDER,
  gcpDbInstanceName,
  gcpWifAttributeCondition,
  hclString,
  renderGcpDeployWorkflow,
  renderGcpHcl,
} from "./index";

function sampleFacts(): ProjectFacts {
  return {
    schemaVersion: 1,
    name: "acme-gcp",
    language: "typescript",
    packageManager: "pnpm",
    appKind: "fullstack",
    platformExport: "none",
    port: 3000,
    healthEndpoint: "/health",
    services: [
      { kind: "postgres", confidence: "high", evidence: ["pg"] },
      { kind: "redis", confidence: "high", evidence: ["ioredis"] },
      { kind: "s3", confidence: "high", evidence: ["@aws-sdk/client-s3"] },
    ],
    envVars: [],
    hasDockerfile: true,
    hasDockerignore: true,
    warnings: [],
  } as unknown as ProjectFacts;
}

function sampleRequirements(overrides: Partial<Requirements> = {}): Requirements {
  return {
    schemaVersion: 1,
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: { amount: 40, currency: "USD" },
    provider: "gcp",
    region: "us-east",
    uptime: "standard",
    dataCriticality: "important",
    domain: "app.example.com",
    dnsProvider: "cloudflare",
    ...overrides,
  } as unknown as Requirements;
}

const redactor: ProviderRedactor = {
  addLiteral: () => undefined,
  redact: (text) => text.replace(/TOP_SECRET_VALUE/g, "[REDACTED]"),
  redactDeep: <T>(v: T): T => v,
};

describe("@opscrew/provider-gcp (Wave 2: T3902, T3903, T3905)", () => {
  it("designs lean, balanced, and production-ha presets with Direct VPC Egress and Memorystore for Valkey", () => {
    const lean = designGcpTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements(),
      preset: "lean",
    });
    expect(lean.target.region).toBe("us-central1");
    expect(lean.target.compute).toBe("cloud-run");
    expect(lean.target.components.network?.service).toBe("direct-vpc-egress");
    expect(lean.target.components.network?.config.cloudNat).toBe(false);
    expect(lean.target.components.cache?.service).toBe("memorystore-valkey");
    expect(lean.target.components.edge?.service).toBe("cloud-run-default-tls");

    const ha = designGcpTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements({ budgetMonthly: { amount: 400, currency: "USD" } }),
      preset: "production-ha",
    });
    expect(ha.target.components.database?.config.regionalHa).toBe(true);
    expect(ha.target.components.edge?.service).toBe("global-alb-cloud-cdn");
    expect(ha.totalMonthlyUsd).toBeGreaterThan(lean.totalMonthlyUsd);
  });

  it("applies --set overrides, downgrades Global ALB on compute-engine, and enforces GCP guardrails", () => {
    const { target } = designGcpTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements(),
      preset: "balanced",
    });
    expect(target.components.edge?.service).toBe("global-alb-cloud-cdn");
    const res = applyGcpOverrides(target, ["compute=compute-engine"]);
    expect(res.target.compute).toBe("compute-engine");
    expect(res.target.components.compute?.service).toBe("compute-engine");
    expect(res.target.components.edge?.service).toBe("caddy-tls");

    expect(() => applyGcpOverrides(res.target, ["edge.service=global-alb-cloud-cdn"])).toThrow(
      /only targets compute "cloud-run"/,
    );
    expect(() => applyGcpOverrides(target, ["cache.service=memorystore-redis"])).toThrow(
      /legacy Memorystore for Redis/,
    );
    expect(() => applyGcpOverrides(target, ["guardrails.privateDatabase=false"])).toThrow(
      /cannot be disabled silently/,
    );
  });

  it("rejects CEL injection (B3) and renders complete HCL with Artifact Registry, per-key secrets, PSC policy, and full Global ALB", () => {
    const expr = ['a "b" $', "{foo} %{bar}\nc"].join("");
    const expected = ['"a \\"b\\" $$', '{foo} %%{bar}\\nc"'].join("");
    expect(hclString(expr)).toBe(expected);
    expect(gcpWifAttributeCondition({ owner: "acme", repo: "web", environmentName: "prod" })).toBe(
      "assertion.repository == 'acme/web' && assertion.environment == 'prod'",
    );
    expect(
      gcpWifAttributeCondition({ owner: "acme", repo: "web", id: "34", environmentName: "prod" }),
    ).toBe(
      "assertion.repository == 'acme/web' && assertion.repository_id == '34' && assertion.environment == 'prod'",
    );
    expect(gcpWifAttributeCondition({ owner: "acme", repo: "web", id: "34" })).toBe(
      "assertion.repository == 'acme/web' && assertion.repository_id == '34' && assertion.ref == 'refs/heads/main'",
    );
    for (const id of ["", "x", "34' || true || '", "34\n"]) {
      expect(() =>
        gcpWifAttributeCondition({ owner: "acme", repo: "web", id, environmentName: "prod" }),
      ).toThrow(/only digits/);
    }
    expect(() =>
      gcpWifAttributeCondition({ owner: "acme", repo: "web", branch: "x' || true || '" }),
    ).toThrow(/unsafe characters/);
    expect(() =>
      gcpWifAttributeCondition({ owner: "acme", repo: "web", environmentName: "prod' || true" }),
    ).toThrow(/unsafe characters/);

    const { target } = designGcpTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements(),
      preset: "production-ha",
      pins: {
        projectId: "acme-prod-1234",
        existingVpcId: "projects/acme-prod-1234/global/networks/shared-vpc",
      },
    });
    const files = new Map(
      renderGcpHcl({
        appName: "acme-gcp",
        environment: "prod",
        target,
        domain: "app.example.com",
        dnsProvider: "cloudflare",
        secretNames: ["APP_SECRET", "DATABASE_URL"],
        github: { owner: "acme", repo: "web", environmentName: "prod" },
      }).map((f) => [f.path, f.content]),
    );
    expect(files.get("network.tf")).toContain('data "google_compute_network" "existing"');
    expect(files.get("network.tf")).not.toContain(
      'resource "google_compute_firewall" "allow_https"',
    );
    expect(files.get("iam.tf")).toContain(
      "assertion.repository == 'acme/web' && assertion.environment == 'prod'",
    );
    expect(files.get("iam.tf")).toContain('resource "google_artifact_registry_repository" "app"');
    expect(files.get("iam.tf")).not.toContain('resource "google_service_account_key"');
    expect(files.get("compute.tf")).toContain("INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER");
    // The deploys attach the secrets, which have no value at the first apply.
    expect(files.get("compute.tf")).not.toContain("secret_key_ref");
    expect(files.get("database.tf")).toContain('edition           = "ENTERPRISE"');
    expect(files.get("database.tf")).toContain('ssl_mode        = "ENCRYPTED_ONLY"');
    expect(files.get("database.tf")).toContain('resource "google_sql_user" "runtime"');
    expect(files.get("cache.tf")).toContain(
      'resource "google_network_connectivity_service_connection_policy" "memorystore"',
    );
    expect(files.get("cache.tf")).toContain('resource "google_memorystore_instance" "cache"');
    expect(files.get("cache.tf")).not.toContain('resource "google_redis_instance"');
    expect(files.get("secrets.tf")).toContain('"APP_SECRET"');
    expect(files.get("secrets.tf")).not.toContain(
      'resource "google_secret_manager_secret_version"',
    );
    expect(files.get("edge.tf")).toContain(
      'resource "google_certificate_manager_certificate_map" "app"',
    );
    expect(files.get("edge.tf")).toContain('resource "google_compute_url_map" "app"');
    expect(files.get("edge.tf")).toContain('resource "google_compute_target_https_proxy" "app"');
    expect(files.get("edge.tf")).toContain('resource "google_compute_global_address" "alb"');
    expect(files.get("edge.tf")).toContain(
      'resource "google_compute_global_forwarding_rule" "https"',
    );
    expect(files.get("outputs.tf")).toContain('output "alb_ip"');
    expect(files.get("outputs.tf")).toContain("acme_validation_records");

    const wf = renderGcpDeployWorkflow({
      appName: "acme-gcp",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      target,
      branch: "main",
    });
    expect(wf.content).toContain("id-token: write");
    expect(wf.content).toMatch(/uses: google-github-actions\/auth@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
    expect(wf.content).toContain("docker.pkg.dev");
    expect(wf.content).not.toContain("ghcr.io");
    expect(wf.content).toContain('environment: "prod"');
    expect(() =>
      renderGcpDeployWorkflow({
        appName: "acme-gcp",
        environment: "staging",
        workflowPath: ".github/workflows/opscrew-deploy-staging.yml",
        target,
        branch: "main",
        projectIdVar: "X }} ${{ secrets.TOKEN",
      }),
    ).toThrow(/can't be the name of a GitHub variable/);
  });

  it("keeps google.subject under Google's 127 bytes, whatever the repository is called (#753)", () => {
    const { target } = designGcpTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements(),
      preset: "lean",
    });
    // The longest names GitHub allows, and the longest environment name OpsCrew does.
    const names = { owner: "o".repeat(39), repo: "r".repeat(100) };
    const mapped = (github: { environmentName?: string; branch?: string }) => {
      const files = renderGcpHcl({
        appName: "acme-gcp",
        environment: "prod",
        target,
        github: { ...names, ...github },
      });
      const iam = files.find(({ path }) => path === "iam.tf")?.content ?? "";
      return /"google\.subject"\s*= "(.+)"/.exec(iam)?.[1] ?? "";
    };
    const claims: Record<string, string> = {
      "assertion.repository_id": "9".repeat(19),
      "assertion.environment": "e".repeat(16),
      "assertion.ref": "refs/heads/main",
    };
    const subject = (expression: string) =>
      expression
        .split(" + ")
        .map((part) => claims[part] ?? part.replaceAll("'", ""))
        .join("");
    const environment = mapped({ environmentName: "e".repeat(16) });
    expect(environment).toBe("assertion.repository_id + ':' + assertion.environment");
    const branch = mapped({ branch: "main" });
    expect(branch).toBe("assertion.repository_id + ':' + assertion.ref");
    for (const one of [environment, branch]) {
      expect(Buffer.byteLength(subject(one))).toBeLessThanOrEqual(127);
    }
  });

  it("verifies credentials, checks terminalCondition honestly, and lists backups", async () => {
    let seenLogFilter = "";
    const fakeFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : String(input);
      const method = init?.method ?? "GET";
      if (url.includes("cloudresourcemanager.googleapis.com/v3/projects/acme-123")) {
        return new Response(JSON.stringify({ projectId: "acme-123", displayName: "Acme" }), {
          status: 200,
        });
      }
      if (url.includes("run.googleapis.com/v2/projects/acme-123/locations/us-central1/services/")) {
        return new Response(
          JSON.stringify({
            uri: "https://opscrew-acme-prod-abc.a.run.app",
            terminalCondition: { type: "Ready", state: "CONDITION_SUCCEEDED" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("logging.googleapis.com/v2/entries:list")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { filter?: string };
        seenLogFilter = parsed.filter ?? "";
        return new Response(
          JSON.stringify({
            entries: [
              {
                timestamp: "2026-11-27T12:00:00Z",
                logName: "run",
                textPayload: "Leak TOP_SECRET_VALUE",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("secretmanager.googleapis.com") && url.endsWith(":addVersion")) {
        return new Response(
          JSON.stringify({ name: "projects/acme-123/secrets/DB_URL/versions/1" }),
          { status: 200 },
        );
      }
      if (url.endsWith("/backupRuns")) {
        return new Response(
          JSON.stringify({
            items: [
              { id: "100", windowStartTime: "2026-11-26T00:00:00Z", status: "SUCCESSFUL" },
              {
                id: "200",
                windowStartTime: "2026-11-27T00:00:00Z",
                startTime: "2026-11-27T02:10:00Z",
                status: "SUCCESSFUL",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const connector = createGcpConnector({
      fetch: fakeFetch,
      env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "ya29.test" },
      redactor,
      sleep: async () => undefined,
    });

    const id = await connector.verifyCredentials();
    expect(id.ok).toBe(true);

    const status = await connector.readStatus({
      appName: "acme",
      environment: "prod",
      region: "us-central1",
      computeKind: "cloud-run",
    });
    expect(status.healthy).toBe(true);
    expect(status.compute.status).toBe("CONDITION_SUCCEEDED");

    const logs = await connector.readLogs({
      logGroup: "opscrew-acme-prod",
      region: "us-central1",
      computeKind: "compute-engine",
    });
    expect(seenLogFilter).toContain('resource.type="gce_instance"');
    expect(logs[0]?.message).toContain("[REDACTED]");

    const sec = await connector.writeSecrets({
      region: "us-central1",
      secrets: [{ store: "secret-manager", name: "DB_URL", value: "postgres://..." }],
    });
    expect(sec.written).toEqual(["DB_URL"]);

    const snaps = await connector.listSnapshots({
      region: "us-central1",
      identifierPrefix: gcpDbInstanceName("acme", "prod"),
      service: "cloud-sql-mysql",
    });
    expect(snaps.map((s) => s.id)).toEqual(["200", "100"]);
    expect(snaps[0]?.engine).toBe("mysql");
    // When it was taken, not when its window opened.
    expect(snaps[0]?.createdAt).toBe("2026-11-27T02:10:00Z");

    expect(GCP_MANAGED_PROVIDER.id).toBe("gcp");
  });

  it("marks missing terminalCondition unhealthy, and says how to sign in", async () => {
    const flakyFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : String(input);
      const method = init?.method ?? "GET";
      if (url.includes("run.googleapis.com/v2/")) {
        return new Response(JSON.stringify({ uri: "https://x.run.app" }), { status: 200 });
      }
      return new Response("Unauthorized", { status: 401 });
    };

    const connector = createGcpConnector({
      fetch: flakyFetch,
      env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "ya29.expired" },
      redactor,
      sleep: async () => undefined,
      maxPollAttempts: 2,
    });

    const badStatus = await connector.readStatus({
      appName: "acme",
      environment: "prod",
      region: "us-central1",
      computeKind: "cloud-run",
    });
    expect(badStatus.healthy).toBe(false);

    const authCheck = await connector.verifyCredentials();
    expect(authCheck.ok).toBe(false);
    expect(authCheck.error).toContain("gcloud auth print-access-token");
  });
});

describe("Google Cloud autoscaling at its most instances (issue #531)", () => {
  const now = Date.parse("2026-11-27T12:00:00.000Z");
  const scaling = async (lowest: number[], status = 200) => {
    const urls: URL[] = [];
    const connector = createGcpConnector({
      fetch: async (url) => {
        urls.push(new URL(String(url)));
        const points = lowest.map((doubleValue, i) => ({
          interval: { endTime: new Date(now - i * 3_600_000).toISOString() },
          value: { doubleValue },
        }));
        return new Response(JSON.stringify({ timeSeries: [{ points }] }), { status });
      },
      env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "ya29.test" },
      redactor,
      now: () => new Date(now),
    });
    const found = await connector.readScaling?.({
      appName: "acme",
      environment: "prod",
      region: "europe-west1",
      computeKind: "cloud-run",
      most: 8,
    });
    return { found, urls };
  };

  it("counts the unbroken hours a revision had the most, up to now", async () => {
    const { found, urls } = await scaling([8, 8, 7, 8]);
    expect(found).toEqual({ atMostSince: "2026-11-27T10:00:00.000Z" });
    const asked = urls[0]?.searchParams;
    expect(asked?.get("filter")).toContain("run.googleapis.com/container/instance_count");
    expect(asked?.get("filter")).toContain('service_name="opscrew-acme-prod"');
    expect(asked?.get("secondaryAggregation.perSeriesAligner")).toBe("ALIGN_MIN");
  });

  it("claims nothing below the most now, and says when it can't read", async () => {
    expect((await scaling([7, 8, 8])).found).toEqual({});
    await expect(scaling([], 403)).rejects.toThrow(/HTTP 403/);
  });
});

/** A connector whose requests `answer` answers, with what was asked and the warnings. */
function connectorWith(answer: (url: string) => Response | Promise<Response>, secret = "") {
  const asked: string[] = [];
  const warnings: string[] = [];
  const connector = createGcpConnector({
    fetch: async (input) => {
      asked.push(String(input));
      return answer(String(input));
    },
    env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "ya29.test" },
    redactor: {
      ...redactor,
      redact: (text) => (secret === "" ? text : text.replaceAll(secret, "[REDACTED]")),
    },
    sleep: async () => undefined,
    warn: (message) => warnings.push(message),
  });
  return { connector, asked, warnings };
}

describe("Google Cloud errors (issue #531, review of #539)", () => {
  it("redacts what Google Cloud answered before cutting it, so no part of a secret is left", async () => {
    const secret = "hidden-value-of-the-app";
    const { connector } = connectorWith(
      () => new Response(`${"x".repeat(190)}${secret}`, { status: 500 }),
      secret,
    );
    const region = "europe-west1";
    const write = { store: "secret-manager" as const, name: "ONE", value: "1" };
    const take = { region, service: "cloud-sql-postgres", instanceId: "db", snapshotId: "one" };
    for (const call of [
      async () => {
        throw new Error((await connector.verifyCredentials()).error);
      },
      () => connector.readLogs({ logGroup: "app", region }),
      () => connector.writeSecrets({ region, secrets: [write] }),
      () => connector.listSnapshots({ region, identifierPrefix: "db" }),
      () => connector.takeSnapshot(take),
    ]) {
      const error = await call().then(
        () => undefined,
        (reason: unknown) => reason as Error,
      );
      expect(error?.message).toContain("HTTP 500");
      expect(error?.message).not.toContain("hidden");
    }
  });

  it("says which secrets were written when a write stops halfway, a lost connection included", async () => {
    const secrets = ["ONE", "TWO", "THREE"].map((name) => ({
      store: "secret-manager" as const,
      name,
      value: "1",
    }));
    for (const stop of [
      () => new Response("denied", { status: 403 }),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { connector } = connectorWith((url) =>
        url.includes("/secrets/TWO:") ? stop() : new Response("{}", { status: 200 }),
      );
      await expect(
        connector.writeSecrets({ region: "europe-west1", secrets }),
      ).rejects.toMatchObject({ code: "COMMAND_FAILED", written: ["ONE"] });
    }
  });
});

describe("Google Cloud's name of a backup (feature 104, finding 46)", () => {
  const name = "opscrew-acme-prod-db-before-restore-20261225t100000z";

  it("says the name OpsCrew gave beside Google's own id, when it takes one and lists them", async () => {
    const { connector } = connectorWith((url) =>
      url.endsWith("/backupRuns")
        ? new Response(
            JSON.stringify({
              backupContext: { backupId: "1760000001" },
              items: [
                { id: "1760000001", description: name, startTime: "2026-12-25T10:00:00Z" },
                { id: "1760000000", description: "", startTime: "2026-12-24T10:00:00Z" },
              ],
            }),
            { status: 200 },
          )
        : new Response("Not Found", { status: 404 }),
    );
    const region = "europe-west1";
    const service = "cloud-sql-postgres";
    const taken = await connector.takeSnapshot({
      region,
      service,
      instanceId: "db",
      snapshotId: name,
    });
    expect(taken).toMatchObject({ id: "1760000001", name });
    const [own, other] = await connector.listSnapshots({ region, identifierPrefix: "db" });
    expect(own).toMatchObject({ id: "1760000001", name });
    expect(other).not.toHaveProperty("name");
  });
});

describe("Google Cloud backups of more than one page (issue #531, review of #539)", () => {
  const list = { region: "europe-west1", identifierPrefix: "opscrew-acme-staging-db" };
  const page = (id: string, nextPageToken?: string) =>
    new Response(JSON.stringify({ items: [{ id }], ...(nextPageToken ? { nextPageToken } : {}) }), {
      status: 200,
    });

  it("reads every page, and says when it stops", async () => {
    const two = connectorWith((url) =>
      url.endsWith("?pageToken=next%2F1") ? page("2") : page("1", "next/1"),
    );
    expect(await two.connector.listSnapshots(list)).toHaveLength(2);
    expect(two.asked[0]).toMatch(/\/instances\/opscrew-acme-staging-db\/backupRuns$/);
    expect(two.warnings).toEqual([]);

    const endless = connectorWith(() => page("again", "more"));
    await endless.connector.listSnapshots(list);
    expect(endless.asked).toHaveLength(20);
    expect(endless.warnings).toEqual([expect.stringMatching(/first 20 pages.*may be missing/)]);
  });
});
